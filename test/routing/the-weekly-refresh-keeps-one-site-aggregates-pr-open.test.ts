import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { IssueGateway } from "#src/lib/escalate.js";
import { parseRefreshSteps, recordFieldTrialsRefresh } from "#src/lib/field-trials-refresh.js";
import { planSiteAggregateRefresh, runSiteAggregateRefresh, runSiteAggregateRefreshMain } from "#src/lib/field-trials-site-aggregates.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { parseAcceptanceBlock } from "#src/lib/review.js";
import { namesWithheldModel, withheldModelDigest } from "#src/lib/withheld-models.js";
import { ghStubPath, pathWith } from "#test/helpers/gh-stub.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const now = "2026-12-21T04:30:00.000Z";
const week = "2026-12-21";
const consent = { by: "owner", at: "2026-11-19T19:24:49.000Z" };
const callsDerivation = "jq '.lastGood.cohorts | group_by(.dimensions.model) | map({modelId:.[0].dimensions.model, assignments:(map(.assignments)|add), workerCallsOk:(map(.workerCallSuccess)|add), workerCallsFailed:(map(.workerCallFailure)|add), apiCostUsd:(map(.apiCostUsd)|add), subscriptionNotionalUsd:(map(.subscriptionNotionalUsd)|add), servedModelObserved:(map(.servedModelObserved)|add)})' state/benchmark-cohort-index.json; rows with fewer than 100 calls withheld; USD rounded to cents";
const callsDerivationNow = `${callsDerivation}; a row the site's reader refuses withheld`;
const mergeDerivation = "Tasks whose first implement run started in the cohort window, across the core, Console and site fleets (scripts/recon-task-merges.mjs over the host ledgers). A task's first build is its first implement run that reached a worker assignment (a run blocked at dispatch before any worker is skipped), and its model is the model selected for that assignment. Merged means a pull request carrying the task (a run-<task>- head branch or a Remudero-Task trailer, scripts/list-merged-task-prs.mjs) merged into main on or after that run began and no later than asOf; hours to merge run from that start to the first such merge. Stepped up means the fleet moved the task to a stronger model at least once. Models with fewer than 20 tasks and risk or fleet cells with fewer than 10 tasks are withheld; hours to merge need 10 merged tasks.";
const prUrl = "https://github.com/craigoley/remudero-site/pull/17";
const fleetPath = "data/fleet-activity.json";
const callsPath = "data/model-call-reliability.json";
const mergePath = "data/model-task-merge-rate.json";
const rolesPath = "data/model-role-reliability.json";
const rolesConsent = { by: "owner", at: "2026-11-23T20:14:14.000Z" };
const rolesDerivation = "scripts/recon-model-roles.mjs 30 over the core, Console and site host ledgers: each worker.assignment's selected model, "
  + "its role from its run's run.start type or else its lane, and its outcome from the last worker.attempt or verdict row naming it; "
  + "then scripts/derive-model-role-reliability.mjs: lanes mapped to public categories as core LANE_CATEGORIES does, unmapped lanes "
  + "dropped, rows with fewer than 100 calls withheld, a failed count of 1 to 9 published as null.";
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

const scriptDerivation = "scripts/derive-model-call-reliability.mjs over state/benchmark-cohort-index.json: the last good snapshot's cohorts "
  + "summed by model; rows with fewer than 100 calls withheld; a failed count of 1 to 9 published as null, with the assignment and served "
  + "counts beside it; a row the site's reader refuses withheld; USD rounded to cents.";
const callsReader = "lib/model-call-reliability.ts";
// A short copy of the site's scripts/derive-model-call-reliability.mjs (PORTAL-T100), which owns the publication rules.
const siteCallsScript = `import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { parseModelCallReliability } from ${JSON.stringify(["..", callsReader].join("/"))};
const [path, at, out] = process.argv.slice(2);
const text = readFileSync(path, "utf8"), { lastGood } = JSON.parse(text), sums = new Map();
for (const c of lastGood.cohorts) {
  const row = sums.get(c.dimensions.model) ?? { modelId: c.dimensions.model, assignments: 0, callsOk: 0, callsFailed: 0, apiCostUsd: 0, subscriptionNotionalUsd: 0, servedObserved: 0 };
  row.assignments += c.assignments; row.callsOk += c.workerCallSuccess; row.callsFailed += c.workerCallFailure;
  row.apiCostUsd = Math.round((row.apiCostUsd + c.apiCostUsd) * 100) / 100; row.servedObserved += c.servedModelObserved;
  sums.set(row.modelId, row);
}
const fits = (row) => row.callsOk + row.callsFailed <= row.assignments && row.servedObserved <= row.assignments;
const fewest = (row) => row.callsOk + (row.callsFailed ?? 1);
const days = lastGood.cohorts.map(c => c.dimensions.day).sort();
const file = { asOf: lastGood.asOf, firstDay: days[0], lastDay: days.at(-1), sourceSha256: createHash("sha256").update(text).digest("hex"),
  derivation: ${JSON.stringify(scriptDerivation)}, consent: { by: "owner", at } };
const rows = [], leftOut = [];
for (const row of [...sums.values()].map(row => fits(row) && row.callsFailed > 0 && row.callsFailed < 10 ? { ...row, assignments: null, callsFailed: null, servedObserved: null } : row)
  .sort((a, b) => fewest(b) - fewest(a) || (a.modelId < b.modelId ? -1 : 1))) {
  if (fewest(row) >= 100 && parseModelCallReliability({ ...file, rows: [row] })) rows.push(row);
  else leftOut.push({ modelId: row.modelId });
}
if (rows.length === 0) throw new Error("the reader refuses the file");
writeFileSync(out, JSON.stringify({ ...file, rows }));
console.log(JSON.stringify({ leftOut }));`;

// A short copy of the site's scripts/derive-model-role-reliability.mjs, which owns the publication rules.
const siteRolesScript = (derivation: string, stamp: unknown, withheldRoles = [{ role: "long-context-drafting", reason: "Most drafting calls failed." }]) => `import { readFileSync, writeFileSync } from "node:fs";
const recon = JSON.parse(readFileSync(process.argv[2], "utf8"));
const rows = Object.entries(recon.cells).map(([key, cell]) => ({ role: key.split("|")[1], modelId: key.split("|")[0], callsOk: cell.ok, callsFailed: cell.failed }));
writeFileSync(process.argv[process.argv.indexOf("--out") + 1], JSON.stringify({ asOf: recon.asOf, windowDays: recon.days,
  derivation: ${JSON.stringify(derivation)}, consent: ${JSON.stringify(stamp)}, withheldRoles: ${JSON.stringify(withheldRoles)}, rows }));`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-weekly-site-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main");
  for (const path of ["data", "scripts", "lib"]) mkdirSync(join(main, path), { recursive: true });
  const write = (file: string, value: unknown) => writeFileSync(join(main, file), json(value));
  const oldAsOf = "2026-12-14T04:30:00.000Z";
  const oldWeek = "2026-12-07T00:00:00.000Z";
  write(fleetPath, { generatedAt: oldAsOf, weeks: [{ weekStart: oldWeek }] });
  write(callsPath, { asOf: oldAsOf, derivation: callsDerivation, consent, rows: [] });
  write(mergePath, { asOf: oldAsOf, derivation: mergeDerivation, consent, rows: [],
    cohortStart: "2026-11-11", cohortEnd: "2026-12-11", settleDays: 3 });
  write("package.json", { dependencies: { commonmark: "0.31.2" } });
  const ledgers = { core: join(root, "core"), site: join(root, "site"), console: join(root, "console") };
  for (const dir of Object.values(ledgers)) mkdirSync(dir);
  const cohort = (model: string, ok: number, failed: number) => ({ dimensions: { model, day: "2026-12-20" },
    assignments: ok + failed, workerCallSuccess: ok, workerCallFailure: failed, servedModelObserved: ok,
    apiCostUsd: 1.234, subscriptionNotionalUsd: 0 });
  writeFileSync(join(ledgers.core, "benchmark-cohort-index.json"), json({ lastGood: { asOf: now,
    cohorts: [cohort("first", 95, 10), cohort("withheld", 20, 0), cohort("second", 130, 0)] } }));
  const script = (file: string, contents: string) => writeFileSync(join(main, file), contents);
  script("scripts/generate-fleet-activity.mjs", `
    import { writeFileSync } from "node:fs";
    const now = new Date(process.argv[process.argv.indexOf("--now") + 1]);
    now.setUTCDate(now.getUTCDate() - ((now.getUTCDay() + 6) % 7) - 7);
    now.setUTCHours(0, 0, 0, 0);
    writeFileSync(process.argv[process.argv.indexOf("--out") + 1], JSON.stringify({
      generatedAt: new Date().toISOString(), weeks: [{ weekStart: now.toISOString() }]
    }));
  `);
  script("lib/fleet-activity.ts", "export const parseFleetActivity = (v: { weeks: unknown[] }) => v.weeks.length > 0 ? v : null;");
  script("lib/model-call-reliability.ts", "export const parseModelCallReliability = (v: { refused?: boolean }) => v.refused ? null : v;");
  script("scripts/recon-task-merges.mjs", `console.log(JSON.stringify({ asOf: "${now}", tasks: [],
    sources: process.argv.slice(3).map(arg => ({ label: arg.split("=")[0], files: 1, newestTs: "${now}" }))
  }));`);
  script("scripts/list-merged-task-prs.mjs", "console.log('[]');");
  // The file by kind of work is current unless a test makes it old, so the other files alone decide the earlier tests.
  write(rolesPath, { asOf: now, derivation: rolesDerivation, consent: rolesConsent, rows: [] });
  script("scripts/recon-model-roles.mjs", `console.log(JSON.stringify({ asOf: "${now}", days: Number(process.argv[2]),
    sources: process.argv.slice(3).map(arg => ({ label: arg.split("=")[0], files: 1, newestTs: "${now}" })),
    cells: { "first|implement": { ok: 200, failed: 20 }, "second-large|review": { ok: 300, failed: 0 } } }));`);
  script("scripts/derive-model-role-reliability.mjs", siteRolesScript(rolesDerivation, rolesConsent));
  script("lib/model-role-reliability.ts", "export const parseModelRoleReliability = (v) => v;");
  const siblingParser = "./model-call-reliability";
  script("lib/model-task-merge-rate.ts", `
    import { parseModelCallReliability } from ${JSON.stringify(siblingParser)};
    export const parseModelTaskMergeRate = parseModelCallReliability;
    export function deriveModelTaskMergeRate(recon, prs, options) {
      return { asOf: recon.asOf, ...options, settleDays: 3, consent: { by: "owner", at: options.consentAt }, rows: [] };
    }
  `);
  const requests: { method: string; path: string; args: string[] }[] = [];
  const state = { open: false, body: "", closedBody: "", branch: false, fail: "", clones: 0, baseTree: "",
    files: [] as { path: string; content: string }[] };
  const fetch: GhApiFetcher = (args) => {
    const flag = args.indexOf("--method");
    const method = flag < 0 ? "GET" : args[flag + 1]!;
    const path = args[(flag < 0 ? 0 : flag + 1) + 1]!;
    requests.push({ method, path, args });
    const field = (key: string) => args.find(arg => arg.startsWith(key + "="))?.slice(key.length + 1);
    const row = { number: 17, html_url: prUrl, body: state.body, draft: false, state: "open", base: { ref: "main" } };
    if (path.includes("/pulls?")) {
      if (state.open) return [row];
      return state.closedBody ? [{ ...row, body: state.closedBody, state: "closed" }] : [];
    }
    if (path.includes("/git/matching-refs/")) return state.branch ? [{ ref: "refs/heads/site-aggregates-weekly" }] : [];
    if (path.endsWith(state.fail) && state.fail) throw new Error("GitHub rejected the write");
    if (path.endsWith("/git/trees")) {
      const { base_tree, tree } = JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8"));
      state.baseTree = base_tree;
      state.files = tree;
      return { sha: "next-tree" };
    }
    if (path.endsWith("/git/commits")) return { sha: "next-commit" };
    if (path.includes("/git/refs")) {
      state.branch = true;
      return { ref: "refs/heads/site-aggregates-weekly", object: { sha: field("sha") } };
    }
    if (path.endsWith("/pulls") || path.endsWith("/pulls/17")) {
      state.open = true;
      state.body = field("body")!;
      return { ...row, body: state.body };
    }
    throw new Error(`unexpected request: ${args.join(" ")}`);
  };
  const deps: NonNullable<Parameters<typeof runSiteAggregateRefresh>[1]> = {
    fetch,
    cloneToken: async () => ({ ok: true, token: "fixture-token" }),
    checkout: (dir) => {
      state.clones++;
      cpSync(main, dir, { recursive: true });
      return { baseSha: "base-commit", baseTree: "base-tree" };
    },
    spawn: (file, args, opts) => {
      if (file === "npm") return { status: 0, stdout: "", stderr: "" };
      const result = spawnSync(file, args, { ...opts, encoding: "utf8" });
      return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    },
  };
  const input = { nowIso: now, snapshotOk: true, checkoutRoot: join(root, "checkouts"), ledgers };
  const paths = { checkoutRoot: input.checkoutRoot, siteLedger: ledgers.site, consoleLedger: ledgers.console };
  /** The other two files already carry this week, so the call reliability file alone decides the outcome. */
  const othersCurrent = () => {
    write(fleetPath, { generatedAt: now, weeks: [{ weekStart: "2026-12-14T00:00:00.000Z" }] });
    write(mergePath, { asOf: now, derivation: mergeDerivation, consent, rows: [], cohortStart: "2026-11-18", cohortEnd: "2026-12-18", settleDays: 3 });
  };
  return { root, input, paths, deps, state, requests, write, script, main, othersCurrent };
}

test("W1-T14538 criterion 1: the recorded derivations preserve consent and the site parser can refuse the pass", async (t) => {
  const f = fixture(t);
  const site = gitRepo({ scope: t });
  cpSync(f.main, site.dir, { recursive: true });
  site.git("add", "--all");
  site.git("commit", "-m", "test: seed site aggregates");
  const staged = await runSiteAggregateRefresh(f.input, { ...f.deps, checkout: undefined, siteUrl: site.dir });
  assert.equal(staged.state, "staged", JSON.stringify(staged));
  assert.equal(f.state.baseTree, site.git("rev-parse", "HEAD^{tree}"));
  assert.deepEqual(f.state.files.map(file => file.path), [fleetPath, callsPath, mergePath]);
  const calls = JSON.parse(f.state.files[1]!.content);
  assert.equal(calls.derivation, callsDerivationNow);
  assert.deepEqual(calls.consent, consent);
  assert.deepEqual(calls.rows.map((row: { modelId: string }) => row.modelId), ["second", "first"]);
  assert.equal(calls.rows[1].apiCostUsd, 1.23);
  assert.equal(calls.rows[1].callsFailed, 10);
  const merged = JSON.parse(f.state.files[2]!.content);
  assert.equal(merged.derivation, mergeDerivation);
  assert.deepEqual(merged.consent, consent);
  assert.equal(merged.cohortEnd, "2026-12-18");
  f.state.open = false;
  f.script("lib/model-call-reliability.ts", `export const parseModelCallReliability = (v) => v.asOf === "${now}" ? null : v;`);
  f.othersCurrent();
  f.requests.length = 0;
  const result = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(result.state, "refused");
  assert.match(JSON.stringify(result), /model-call-reliability: the site refuses every row/);
  assert.ok(f.requests.every(request => request.method === "GET"));
  assert.equal(JSON.parse(readFileSync(join(f.main, callsPath), "utf8")).rows.length, 0);
});

test("W1-T14538 criterion 2: good snapshots schedule one ready PR per ISO week on the fixed branch", async (t) => {
  const f = fixture(t);
  assert.equal(planSiteAggregateRefresh({ ...f.input, snapshotOk: false }), null);
  assert.equal(planSiteAggregateRefresh({ ...f.input, completedWeek: week }), null);
  assert.equal(planSiteAggregateRefresh({ ...f.input, nowIso: "2027-01-01T00:00:00.000Z" })?.week, "2026-12-28");
  const first = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(first.state, "staged", JSON.stringify(first));
  assert.equal(await runSiteAggregateRefresh(f.input, f.deps).then(result => result.state), "unchanged");
  assert.equal(f.state.clones, 1, "the existing PR's week survives a lost local receipt");
  f.state.open = false;
  f.state.closedBody = f.state.body;
  assert.equal((await runSiteAggregateRefresh(f.input, f.deps)).state, "unchanged");
  assert.equal(f.state.clones, 1, "the week's merged PR survives a lost local receipt");
  f.state.open = true;
  f.state.closedBody = "";
  const next = await runSiteAggregateRefresh({ ...f.input, nowIso: "2026-12-28T04:30:00.000Z" }, f.deps);
  assert.equal(next.state, "staged", JSON.stringify(next));
  const pullWrites = f.requests.filter(request => request.method !== "GET" && /\/pulls(?:\/17)?$/.test(request.path));
  assert.deepEqual(pullWrites.map(request => request.method), ["POST", "PATCH"]);
  assert.ok(pullWrites[0]!.args.includes("head=site-aggregates-weekly"));
  assert.ok(pullWrites[0]!.args.includes("draft=false"));
  assert.ok(f.requests.some(request => request.path.endsWith("/git/refs/heads/site-aggregates-weekly")));
  for (const item of f.state.files) writeFileSync(join(f.main, item.path), item.content);
  f.state.open = false;
  f.requests.length = 0;
  assert.equal((await runSiteAggregateRefresh({ ...f.input, nowIso: "2026-12-28T04:30:00.000Z" }, f.deps)).state, "unchanged");
  assert.ok(f.requests.every(request => request.method === "GET"));
  const ledgerPath = join(f.input.ledgers.core, "ledger.ndjson");
  const good = { asOf: now, outDir: f.root, ledgerPath, scriptBlob: "a".repeat(40), snapshotAsOf: now,
    steps: parseRefreshSteps(["routing-review=0", "case-files=0"], false) };
  const staged = recordFieldTrialsRefresh(good, { paths: f.paths, run: () => first });
  assert.equal(staged.siteAggregatesCompletedWeek, week);
  const repeat = () => assert.fail("the stored week must prevent another attempt");
  const sameWeek = recordFieldTrialsRefresh(good, { paths: f.paths, run: repeat });
  assert.equal(sameWeek.siteAggregatesCompletedWeek, week);
  assert.equal(sameWeek.siteAggregates, undefined);
});

test("W1-T14538 criterion 3: every changed artifact contributes one discriminating grep proof without a task trailer", async (t) => {
  const f = fixture(t);
  const result = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(result.state, "staged", JSON.stringify(result));
  assert.match(f.state.body, /^## Acceptance$/m);
  assert.doesNotMatch(f.state.body, /^Remudero-Task:/m);
  const criteria = parseAcceptanceBlock(f.state.body);
  assert.equal(criteria.length, 3);
  const proofs = criteria.map(({ proof }) => /^grep: (.+) in (data\/[^\s]+)$/.exec(proof ?? ""));
  assert.deepEqual(proofs.map(proof => proof?.[2]), [fleetPath, callsPath, mergePath]);
  assert.equal((f.state.body.match(/source SHA-256 `[a-f0-9]{64}`/g) ?? []).length, 3);
  for (const proof of proofs) {
    assert.ok(proof);
    const [, pattern, path] = proof;
    const candidate = f.state.files.find(item => item.path === path)!;
    assert.equal(spawnSync("grep", ["-arn", "--", pattern!, join(f.main, path!)]).status, 1);
    const staged = join(f.root, "staged.json");
    writeFileSync(staged, candidate.content);
    assert.equal(spawnSync("grep", ["-arn", "--", pattern!, staged]).status, 0);
  }
});

test("W1-T14538 criterion 4: consent, parser and GitHub failures reach the refresh row without changing its steps", async (t) => {
  const f = fixture(t);
  const checks = [
    { prepare: () => f.write(callsPath, { derivation: callsDerivation }), reason: /consent/, state: "refused" },
    { prepare: () => {
      f.write(callsPath, { asOf: "2026-12-14T04:30:00.000Z", derivation: callsDerivation, consent });
      f.script("lib/model-call-reliability.ts", "export const parseModelCallReliability = () => null;");
    }, reason: /parser|refuses/, state: "refused" },
    { prepare: () => {
      f.script("lib/model-call-reliability.ts", "export const parseModelCallReliability = v => v;");
      f.state.fail = "/pulls";
    }, reason: /GitHub rejected the write/, state: "write-failed" },
  ];
  f.othersCurrent();
  const steps = parseRefreshSteps(["routing-review=7", "case-files=skipped"], false);
  const ledgerPath = join(f.input.ledgers.core, "ledger.ndjson");
  const refresh = { outDir: f.root, ledgerPath, asOf: now, scriptBlob: "a".repeat(40), steps, snapshotAsOf: now,
    issues: { create: () => "https://github.com/craigoley/remudero/issues/1", closeWithComment: () => {} } };
  for (const check of checks) {
    check.prepare();
    const outcome = await runSiteAggregateRefresh(f.input, f.deps);
    const row = recordFieldTrialsRefresh(refresh, { paths: f.paths, run: () => outcome });
    assert.deepEqual(row.steps, steps);
    assert.equal(row.state, "partial");
    assert.equal(row.siteAggregates?.state, check.state);
    assert.match(JSON.stringify(row.siteAggregates), check.reason);
  }
  const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rows.filter(row => row.step === "field-trials.refresh").map(row => row.siteAggregates.state),
    ["refused", "refused", "write-failed"]);
  const thrown = recordFieldTrialsRefresh(refresh, { paths: f.paths, run: () => { throw new Error("runner exploded"); } });
  assert.deepEqual(thrown.siteAggregates, { state: "write-failed", week, reason: "runner exploded" });
  const failed = parseRefreshSteps(["routing-review=0", "case-files=0", "snapshot=3"], true);
  recordFieldTrialsRefresh({ ...refresh, steps: failed, snapshotAsOf: null },
    { paths: f.paths, run: () => assert.fail("a failed snapshot must skip the weekly pass") });
  assert.equal(f.state.open, false);
  assert.equal(f.state.branch, true, "a PR write can fail after its branch was published");
  f.state.fail = "";
  const retry = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(retry.state, "staged", JSON.stringify(retry));
  assert.equal(f.requests.filter(request => request.path.endsWith("/git/refs")).length, 1);
});

test("W1-T17697 criterion 5: the weekly update leaves out a withheld model and refuses a file that still names one", async (t) => {
  const f = fixture(t);
  const withheld = (text: string) => namesWithheldModel(text, [withheldModelDigest("second")]);
  f.script("scripts/recon-task-merges.mjs", `console.log(JSON.stringify({ asOf: "${now}",
    tasks: [{ task: "a", firstModel: "second-2026-12" }, { task: "b", firstModel: "first" }, { task: "c", firstModel: null }],
    sources: process.argv.slice(3).map(arg => ({ label: arg.split("=")[0], files: 1, newestTs: "${now}" })) }));`);
  const derive = (rows: string) => f.script("lib/model-task-merge-rate.ts", `
    export const parseModelTaskMergeRate = (v) => v;
    export function deriveModelTaskMergeRate(recon, prs, options) {
      return { asOf: recon.asOf, ...options, settleDays: 3, consent: { by: "owner", at: options.consentAt }, rows: ${rows} };
    }`);
  derive("recon.tasks.map(task => task.task)");
  const staged = await runSiteAggregateRefresh(f.input, { ...f.deps, withheld });
  assert.equal(staged.state, "staged", JSON.stringify(staged));
  const rowsOf = (path: string) => JSON.parse(f.state.files.find(file => file.path === path)!.content).rows;
  assert.deepEqual(rowsOf(callsPath).map((row: { modelId: string }) => row.modelId), ["first"]);
  assert.deepEqual(rowsOf(mergePath), ["b", "c"]);
  f.state.open = false;
  f.state.files = [];
  derive(`["second-large"]`);
  const refused = await runSiteAggregateRefresh(f.input, { ...f.deps, withheld });
  assert.deepEqual(refused.state === "staged" && refused.notRefreshed, ["model-task-merge-rate: names a model whose results may not be published yet"]);
  assert.deepEqual(f.state.files.map(file => file.path), [fleetPath, callsPath], "the file that names the model is never written");
});

const cohortOf = (model: string, assignments: number, ok: number, failed: number, served = 0) => ({ dimensions: { model, day: "2026-12-20" }, assignments,
  workerCallSuccess: ok, workerCallFailure: failed, servedModelObserved: served, apiCostUsd: 0, subscriptionNotionalUsd: 0 });
const cohorts = (f: ReturnType<typeof fixture>, list: ReturnType<typeof cohortOf>[]) =>
  writeFileSync(join(f.input.ledgers.core, "benchmark-cohort-index.json"), json({ lastGood: { asOf: now, cohorts: list } }));
// The site's row rules after PORTAL-T100: a null failed count stands for 1 to 9 and hides its neighbours; an exact one is refused.
const siteThatHidesSmallCounts = `export const parseModelCallReliability = (v) => v.rows.every(row => row.callsFailed === null
  ? row.assignments === null && row.servedObserved === null
  : row.callsOk + row.callsFailed <= row.assignments && row.servedObserved <= row.assignments
    && (row.callsFailed === 0 || row.callsFailed >= 10)) ? v : null;`;

/** A site checkout that already has PORTAL-T100: its own script, and a reader that takes a hidden count. */
const withSiteScript = (f: ReturnType<typeof fixture>) => {
  f.script("scripts/derive-model-call-reliability.mjs", siteCallsScript);
  f.script("lib/model-call-reliability.ts", siteThatHidesSmallCounts);
};

test("W1-T17709 criterion 1: one file the site refuses never holds back the other weekly files, and the refresh row says why", async (t) => {
  const f = fixture(t);
  f.write(callsPath, { derivation: callsDerivation });
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  assert.deepEqual(f.state.files.map(file => file.path), [fleetPath, mergePath]);
  assert.deepEqual(outcome.state === "staged" && outcome.notRefreshed, ["model-call-reliability: missing consent stamp"]);
});

test("W1-T17709 criterion 2: a row the site refuses is left out by itself, with its model and rule in the refresh row", async (t) => {
  const f = fixture(t);
  // The live site's own row rules: calls within assignments, no count from 1 to 9.
  f.script("lib/model-call-reliability.ts", `export const parseModelCallReliability = (v) => v.rows.every(row => row.modelId !== "odd"
    && row.callsOk + row.callsFailed <= row.assignments && row.servedObserved <= row.assignments
    && [row.callsOk, row.callsFailed].every(value => value === 0 || value >= 10)) ? v : null;`);
  const cohort = (model: string, assignments: number, ok: number, failed: number, served = 0) => ({ dimensions: { model, day: "2026-12-20" }, assignments,
    workerCallSuccess: ok, workerCallFailure: failed, servedModelObserved: served, apiCostUsd: 0, subscriptionNotionalUsd: 0 });
  writeFileSync(join(f.input.ledgers.core, "benchmark-cohort-index.json"), json({ lastGood: { asOf: now, cohorts: [
    cohort("good", 400, 300, 20), cohort("few-failures", 300, 200, 4), cohort("over", 150, 160, 0), cohort("served-over", 140, 120, 0, 141), cohort("odd", 110, 110, 0)] } }));
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  const calls = JSON.parse(f.state.files.find(file => file.path === callsPath)!.content);
  assert.deepEqual(calls.rows.map((row: { modelId: string }) => row.modelId), ["good"]);
  assert.equal(calls.derivation, callsDerivationNow, "the published file says such rows are left out");
  assert.deepEqual(outcome.state === "staged" && outcome.withheldRows, ["few-failures: a count from 1 to 9", "over: 160 calls exceed 150 assignments",
    "served-over: 141 served calls exceed 140 assignments", "odd: refused by the site reader"].map(line => `model-call-reliability: ${line}`));
  // Only the private refresh row names a left-out model: the reason beside a name would publish the count the site hides.
  for (const text of [f.state.body, ...f.state.files.map(file => file.content)]) {
    for (const left of ["few-failures", "served-over", "a count from 1 to 9"]) assert.ok(!text.includes(left), `public text names ${left}`);
  }
  // Next week's pass accepts the wording it wrote itself.
  for (const item of f.state.files) writeFileSync(join(f.main, item.path), item.content);
  f.state.open = false;
  assert.deepEqual(await runSiteAggregateRefresh(f.input, f.deps), { state: "unchanged", week, reason: "no-changes" });
});

test("W1-T19761 criterion 1: the next pass rebuilds only the weekly file that was missed, and the pass after that has nothing left", async (t) => {
  const f = fixture(t);
  f.write(callsPath, { derivation: callsDerivation });
  const pass = { asOf: now, outDir: f.root, ledgerPath: join(f.input.ledgers.core, "ledger.ndjson"), scriptBlob: "a".repeat(40),
    snapshotAsOf: now, steps: parseRefreshSteps(["routing-review=0", "case-files=0"], false) };
  const first = await runSiteAggregateRefresh(f.input, f.deps);
  const missed = recordFieldTrialsRefresh(pass, { paths: f.paths, run: ({ only }) => (assert.equal(only, undefined), first) });
  assert.deepEqual([missed.siteAggregatesCompletedWeek, missed.siteAggregatesMissed], [week, ["model-call-reliability"]]);

  // The cause is gone, but the week's own PR is still open: a second write to its branch would take its files away.
  const retry = { ...f.input, completedWeek: week, missed: ["model-call-reliability"] };
  assert.deepEqual(planSiteAggregateRefresh(retry)?.only, ["model-call-reliability"]);
  f.write(callsPath, { asOf: "2026-12-14T04:30:00.000Z", derivation: callsDerivation, consent, rows: [] });
  const waiting = await runSiteAggregateRefresh(retry, f.deps);
  assert.deepEqual(waiting, { state: "unchanged", week, reason: "earlier-pr-open" });
  assert.deepEqual(recordFieldTrialsRefresh(pass, { paths: f.paths, run: () => waiting }).siteAggregatesMissed, ["model-call-reliability"]);

  f.state.open = false;
  f.state.closedBody = f.state.body;
  const second = await runSiteAggregateRefresh(retry, f.deps);
  assert.deepEqual([second.state, f.state.files.map(file => file.path)], ["staged", [callsPath]], JSON.stringify(second));
  let asked: readonly string[] | undefined;
  const done = recordFieldTrialsRefresh(pass, { paths: f.paths, run: ({ only }) => (asked = only, second) });
  assert.deepEqual([asked, done.siteAggregatesMissed], [["model-call-reliability"], undefined]);
  recordFieldTrialsRefresh(pass, { paths: f.paths, run: () => assert.fail("no file is missing any more") });
  assert.equal(planSiteAggregateRefresh({ ...retry, nowIso: "2026-12-28T04:30:00.000Z" })?.only, undefined, "a new week rebuilds every file");
});

test("W1-T19761 criterion 2: a missed weekly file that fails again on two passes in a row raises the weekly alert", async (t) => {
  const f = fixture(t);
  const pass = { asOf: now, outDir: f.root, ledgerPath: join(f.input.ledgers.core, "ledger.ndjson"), scriptBlob: "a".repeat(40),
    snapshotAsOf: now, steps: parseRefreshSteps(["routing-review=0", "case-files=0"], false) };
  const run = (outcome: Awaited<ReturnType<typeof runSiteAggregateRefresh>>) => {
    const raised: string[] = [];
    const issues: IssueGateway = { create: (title) => { raised.push(title); return prUrl; }, listOpen: () => [], closeWithComment: () => {} };
    const result = recordFieldTrialsRefresh({ ...pass, issues }, { paths: f.paths, run: () => outcome });
    return { raised: raised.length, missed: result.siteAggregatesMissed };
  };
  f.write(callsPath, { derivation: callsDerivation });
  const missed = ["model-call-reliability"];
  assert.deepEqual(run(await runSiteAggregateRefresh(f.input, f.deps)), { raised: 0, missed });
  f.state.open = false;
  const again = await runSiteAggregateRefresh({ ...f.input, completedWeek: week, missed }, f.deps);
  assert.deepEqual(again, { state: "refused", week, reason: "model-call-reliability: missing consent stamp" });
  assert.deepEqual(run(again), { raised: 0, missed });
  assert.deepEqual(run(again), { raised: 1, missed });
});

test("W1-T17742 criterion 1: a model with 1 to 9 failed calls is published with that count hidden", async (t) => {
  const f = fixture(t);
  withSiteScript(f);
  cohorts(f, [cohortOf("few-failures", 300, 200, 4, 180), cohortOf("good", 400, 300, 20, 300)]);
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  const calls = JSON.parse(f.state.files.find(file => file.path === callsPath)!.content);
  assert.deepEqual(calls.rows.map((row: { modelId: string }) => row.modelId), ["good", "few-failures"]);
  assert.deepEqual(calls.rows[1], { modelId: "few-failures", assignments: null, callsOk: 200, callsFailed: null, apiCostUsd: 0, subscriptionNotionalUsd: 0, servedObserved: null });
  assert.equal(calls.rows[0].callsFailed, 20, "a count of 10 or more stays exact");
  assert.equal(outcome.state === "staged" && outcome.withheldRows, undefined);
  assert.equal(calls.derivation, scriptDerivation);
  // Next week's pass reads the file the script wrote.
  for (const item of f.state.files) writeFileSync(join(f.main, item.path), item.content);
  f.state.open = false;
  assert.deepEqual(await runSiteAggregateRefresh(f.input, f.deps), { state: "unchanged", week, reason: "no-changes" });
});

test("W1-T17742 criterion 2: the public rows are the same bytes whatever the hidden count is", async (t) => {
  const published = new Set<string>();
  for (const failed of [1, 5, 9]) {
    const f = fixture(t);
    withSiteScript(f);
    // "near" holds 205 calls: a true-count order would move it above or below the hidden row as the count changes.
    cohorts(f, [cohortOf("near", 300, 190, 15), cohortOf("few-failures", 200 + failed, 200, failed, 200)]);
    const outcome = await runSiteAggregateRefresh(f.input, f.deps);
    assert.equal(outcome.state, "staged", JSON.stringify(outcome));
    published.add(JSON.stringify(JSON.parse(f.state.files.find(file => file.path === callsPath)!.content).rows));
  }
  assert.equal(published.size, 1, [...published].join("\n"));
});

test("W1-T17742 criterion 3: a row whose counts contradict each other is still refused as a data fault", async (t) => {
  const f = fixture(t);
  withSiteScript(f);
  cohorts(f, [cohortOf("good", 400, 300, 20), cohortOf("over", 150, 148, 5), cohortOf("served-over", 140, 120, 5, 141), cohortOf("small", 60, 50, 2)]);
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.deepEqual(outcome.state === "staged" && outcome.withheldRows, ["over: 153 calls exceed 150 assignments",
    "served-over: 141 served calls exceed 140 assignments"].map(line => `model-call-reliability: ${line}`), "a model under the 100-call floor is routine and is not listed");
});

test("the site script never sees a withheld model, and a script that changes the consent stamp is refused", async (t) => {
  const f = fixture(t);
  withSiteScript(f);
  f.othersCurrent();
  cohorts(f, [cohortOf("good", 400, 300, 20), cohortOf("preview-x", 400, 300, 20)]);
  const kept = await runSiteAggregateRefresh(f.input, { ...f.deps, withheld: (text) => namesWithheldModel(text, [withheldModelDigest("preview-x")]) });
  assert.equal(kept.state, "staged", JSON.stringify(kept));
  assert.ok(!f.state.files[0]!.content.includes("preview-x"));
  f.state.open = false;
  f.script("scripts/derive-model-call-reliability.mjs", siteCallsScript.replace('by: "owner", at', 'by: "owner", at: "2026-12-21T00:00:00.000Z"'));
  const changed = await runSiteAggregateRefresh(f.input, f.deps);
  assert.match(JSON.stringify(changed), /derivation changed the published consent/);
});

/** An old file by kind of work, with drafting calls that ended `endedAfterMs` later: one entry a call, null for a call that worked. */
const oldRoles = (f: ReturnType<typeof fixture>, ledgers: Partial<Record<keyof typeof f.input.ledgers, (number | null)[]>>) => {
  f.write(rolesPath, { asOf: "2026-11-23T20:17:22.898Z", derivation: rolesDerivation, consent: rolesConsent, rows: [] });
  for (const [label, dir] of Object.entries(f.input.ledgers)) {
    const at = Date.parse("2026-12-20T10:00:00.000Z");
    const stamp = (ms: number) => new Date(ms).toISOString();
    const call = (id: string, start: number, endedAfterMs: number | null, lane = "inbox-draft") => [
      { ts: stamp(start), step: "worker.assignment", lane, worker_assignment: { id } },
      { ts: stamp(start + (endedAfterMs ?? 200)), step: "worker.attempt", lane, selection_assignment_id: id, success: endedAfterMs === null }];
    const rows = [
      ...(ledgers[label as keyof typeof f.input.ledgers] ?? []).flatMap((ended, index) => call(`${label}-${index}`, at + index * 60_000, ended)),
      // Neither a drafting call before the window nor another lane's quick failure may count.
      ...[0, 1, 2].flatMap(index => call(`${label}-old-${index}`, Date.parse("2026-11-01T00:00:00.000Z") + index, 100)),
      ...[0, 1, 2].flatMap(index => call(`${label}-review-${index}`, at + index, 100, "review"))];
    writeFileSync(join(dir, "ledger.ndjson"), rows.map(row => JSON.stringify(row) + "\n").join(""));
  }
};
const publishedFile = (f: ReturnType<typeof fixture>, path: string) => f.state.files.find(file => file.path === path);

test("W1-T17762 criterion 1: the weekly refresh publishes a newer file by kind of work, built by the site's own scripts", async (t) => {
  const f = fixture(t);
  oldRoles(f, { core: [300, 1000, null], site: [500], console: [4000] });
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  assert.equal(outcome.state === "staged" && outcome.notRefreshed, undefined);
  const roles = JSON.parse(publishedFile(f, rolesPath)!.content);
  assert.deepEqual(roles, { asOf: now, windowDays: 30, derivation: rolesDerivation, consent: rolesConsent,
    withheldRoles: [{ role: "long-context-drafting", reason: "Most drafting calls failed." }], rows: [
    { role: "implement", modelId: "first", callsOk: 200, callsFailed: 20 }, { role: "review", modelId: "second-large", callsOk: 300, callsFailed: 0 }] });
  assert.ok(parseAcceptanceBlock(f.state.body).some(({ proof }) => proof?.endsWith(`in ${rolesPath}`)));
  // Next week's pass accepts the file it wrote itself.
  for (const item of f.state.files) writeFileSync(join(f.main, item.path), item.content);
  f.state.open = false;
  assert.deepEqual(await runSiteAggregateRefresh(f.input, f.deps), { state: "unchanged", week, reason: "no-changes" });
});

test("W1-T17762 criterion 2: the file is refused when the window's drafting calls contradict the reason it gives", async (t) => {
  const windows = [
    { ledgers: { core: [300, 1001, null], site: [500] }, count: "2 of 4" }, // exactly half is not most
    { ledgers: { core: [null, null, null] }, count: "0 of 3" },
    { ledgers: {}, count: "0 of 0" },
  ];
  for (const { ledgers, count } of windows) {
    const f = fixture(t);
    oldRoles(f, ledgers);
    const outcome = await runSiteAggregateRefresh(f.input, f.deps);
    assert.deepEqual(outcome.state === "staged" && outcome.notRefreshed, ["model-role-reliability: the file withholds drafting, "
      + `but ${count} drafting calls in this window failed within a second`], JSON.stringify(outcome));
    assert.equal(publishedFile(f, rolesPath), undefined);
  }
});

test("a file that publishes drafting is kept when those calls work, and refused when most of them failed at once", async (t) => {
  for (const { calls, refused } of [{ calls: [null, null, 300], refused: undefined }, { calls: [300, 400, null], refused: ["model-role-reliability: the file "
    + "publishes drafting, but 2 of 3 drafting calls in this window failed within a second"] }]) {
    const f = fixture(t);
    oldRoles(f, { core: calls });
    f.script("scripts/derive-model-role-reliability.mjs", siteRolesScript(rolesDerivation, rolesConsent, []));
    const outcome = await runSiteAggregateRefresh(f.input, f.deps);
    assert.deepEqual(outcome.state === "staged" && outcome.notRefreshed, refused, JSON.stringify(outcome));
    assert.equal(publishedFile(f, rolesPath) !== undefined, refused === undefined);
  }
});

test("W1-T17762 criterion 3: a refused file by kind of work leaves the other files published", async (t) => {
  const f = fixture(t);
  oldRoles(f, { core: [300, 400] });
  f.script("scripts/recon-model-roles.mjs", `console.log(JSON.stringify({ asOf: "${now}", days: 30, cells: {},
    sources: [{ label: "core", files: 1, newestTs: "${now}" }, { label: "site", files: 0, newestTs: "" }] }));`);
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.deepEqual(f.state.files.map(file => file.path), [fleetPath, callsPath, mergePath]);
  assert.deepEqual(outcome.state === "staged" && outcome.notRefreshed, ["model-role-reliability: recon did not observe these ledgers: console, site"]);
});

test("a drafting count from a ledger that cannot be read in full refuses the file by kind of work", async (t) => {
  const f = fixture(t);
  oldRoles(f, { core: [300, 400] });
  writeFileSync(join(f.input.ledgers.site, "ledger.20261220T000000Z.ndjson.gz"), "not a gzip file");
  const outcome = await runSiteAggregateRefresh(f.input, f.deps);
  assert.match(JSON.stringify(outcome.state === "staged" && outcome.notRefreshed), /model-role-reliability: drafting calls: ledger read incomplete: ledger\.20261220/);
  assert.equal(publishedFile(f, rolesPath), undefined);
});

test("W1-T17762 criterion 4: a changed consent stamp or derivation text refuses the file by kind of work", async (t) => {
  for (const changed of [siteRolesScript(rolesDerivation, { by: "owner", at: now }), siteRolesScript(`${rolesDerivation} More.`, rolesConsent)]) {
    const f = fixture(t);
    oldRoles(f, { core: [300, 400] });
    f.script("scripts/derive-model-role-reliability.mjs", changed);
    const outcome = await runSiteAggregateRefresh(f.input, f.deps);
    assert.deepEqual(outcome.state === "staged" && outcome.notRefreshed,
      ["model-role-reliability: derivation changed the published consent, source time or provenance"]);
    assert.equal(publishedFile(f, rolesPath), undefined);
  }
});

test("W1-T17762 criterion 5: a withheld model never appears in the file by kind of work", async (t) => {
  const f = fixture(t);
  oldRoles(f, { core: [300, 400] });
  const withheld = (text: string) => namesWithheldModel(text, [withheldModelDigest("second")]);
  cohorts(f, [cohortOf("good", 400, 300, 20)]);
  const outcome = await runSiteAggregateRefresh(f.input, { ...f.deps, withheld });
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  assert.deepEqual(JSON.parse(publishedFile(f, rolesPath)!.content).rows.map((row: { modelId: string }) => row.modelId), ["first"]);
});

test("the production site runner and site-token read report a missing write grant and a refusing parser", async (t) => {
  const f = fixture(t);
  const ghLog = join(f.root, "gh.log");
  // The shared stub builder writes the recording CLI stand-in; the fixture adds only the npm no-op beside it.
  const bin = ghStubPath(`#!/bin/sh\nprintf '%s\\n' "GH_TOKEN=$GH_TOKEN $*" >> ${JSON.stringify(ghLog)}\necho '[]'\n`);
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const saved = { PATH: process.env.PATH, GH_APP_ID: process.env.GH_APP_ID,
    GH_APP_INSTALLATION_ID: process.env.GH_APP_INSTALLATION_ID, GH_APP_PRIVATE_KEY_PATH: process.env.GH_APP_PRIVATE_KEY_PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(join(bin, ".."), { recursive: true, force: true });
  });
  process.env.PATH = pathWith(bin);
  for (const key of ["GH_APP_ID", "GH_APP_INSTALLATION_ID", "GH_APP_PRIVATE_KEY_PATH"]) delete process.env[key];
  const production = { ...f.deps, fetch: undefined, spawn: undefined };
  const unwritable = await runSiteAggregateRefresh(f.input, production);
  assert.equal(unwritable.state, "write-failed", JSON.stringify(unwritable));
  assert.match(JSON.stringify(unwritable), /site write grant/);
  const ghCalls = readFileSync(ghLog, "utf8");
  assert.match(ghCalls, /^GH_TOKEN=fixture-token api repos\/craigoley\/remudero-site\/pulls\?head=craigoley:site-aggregates-weekly&state=all/m);
  f.script("lib/model-call-reliability.ts", `export const parseModelCallReliability = (v) => v.asOf === "${now}" ? null : v;`);
  f.othersCurrent();
  const refused = await runSiteAggregateRefresh(f.input, production);
  assert.equal(refused.state, "refused", JSON.stringify(refused));
  assert.match(JSON.stringify(refused), /model-call-reliability: the site refuses every row/);
  f.script("lib/model-call-reliability.ts", "export const parseModelCallReliability = (v) => null;");
  const unreadable = await runSiteAggregateRefresh(f.input, production);
  assert.match(JSON.stringify(unreadable), /model-call-reliability parser: .*site parser refused the artifact/);
});

test("the weekly child entry exits 1 on an invalid invocation and 0 with the outcome line on a valid one", async (t) => {
  const lines: string[] = [];
  assert.equal(await runSiteAggregateRefreshMain([], {}, line => lines.push(line)), 1);
  assert.equal(lines.length, 0, "a refused invocation writes no outcome line");
  const f = fixture(t);
  const saved = { GH_APP_ID: process.env.GH_APP_ID, GH_APP_INSTALLATION_ID: process.env.GH_APP_INSTALLATION_ID,
    GH_APP_PRIVATE_KEY_PATH: process.env.GH_APP_PRIVATE_KEY_PATH };
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of Object.keys(saved)) delete process.env[key];
  const argv = [now, f.input.checkoutRoot, f.input.ledgers.core, f.input.ledgers.site, f.input.ledgers.console];
  assert.equal(await runSiteAggregateRefreshMain(argv, {}, line => lines.push(line)), 0);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.endsWith("\n"));
  assert.deepEqual(JSON.parse(lines[0]!), { state: "write-failed", week, reason: "site read token: app not configured" });
  assert.equal(await runSiteAggregateRefreshMain([...argv, "fleet-activity"], {}, line => lines.push(line)), 0);
  assert.equal(lines[1], lines[0], "a pass for one missed file is a pass of the same week");
});

test("the host wrapper supplies the weekly checkout and both peer ledgers to the real refresh recorder", (t) => {
  const f = fixture(t);
  const registry = join(f.root, "instances.yaml");
  const ledgers = Object.entries(f.input.ledgers);
  for (const [, path] of ledgers) {
    mkdirSync(join(path, "state"));
    writeFileSync(join(path, "state", "ledger.ndjson"), "");
  }
  writeFileSync(registry, ledgers.map(([label, path]) => `  ${label}:\n    state_dir: ${path}\n`).join(""));
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  // Run the container's real shell handoff and substitute the recorder for the collector.
  writeFileSync(join(bin, "docker"), `#!/bin/bash
case "$1" in
  inspect) echo test-image; exit 0 ;;
  exec) echo test-credential; exit 0 ;;
esac
case "$*" in *private-routing-daily-review.mjs*|*private-field-trials-case-files.mjs*) exit 0 ;; esac
while [[ "$#" -gt 0 && "$1" != -c ]]; do shift; done
shift
launch="$1"
shift
exec /bin/sh -c "$launch" "$1" "$TEST_NODE" --import tsx --input-type=module -e '
  import assert from "node:assert/strict";
  import { readFileSync } from "node:fs";
  import { join } from "node:path";
  import { recordFieldTrialsRefresh, parseRefreshSteps } from "#src/lib/field-trials-refresh.js";
  assert.equal(readFileSync(join(process.env.TEST_OUT, "weekly-site-input"), "utf8"),
    "/tmp/field-trials-site-aggregates\\n/field-trials/site\\n/field-trials/console\\n");
  recordFieldTrialsRefresh({ outDir: process.env.TEST_OUT, ledgerPath: process.env.TEST_LEDGER,
    asOf: "${now}", snapshotAsOf: "${now}", scriptBlob: "a".repeat(40),
    steps: parseRefreshSteps(["routing-review=0", "case-files=0"], false),
    issues: { create: () => { throw new Error("no alert is due"); } } });
'
`, { mode: 0o700 });
  writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const ledgerPath = join(f.input.ledgers.core, "state", "ledger.ndjson");
  const outDir = join(f.input.ledgers.core, "state", "field-trials");
  const result = spawnSync("bash", ["deploy/field-trials-refresh.sh"], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000,
    env: { PATH: `${bin}:${process.env.PATH}`, TMPDIR: f.root, TEST_NODE: process.execPath, RMD_INSTANCE_REGISTRY: registry,
      TEST_OUT: outDir, TEST_LEDGER: ledgerPath, NODE_V8_COVERAGE: "" } });
  assert.equal(result.status, 0, result.stderr);
  const row = JSON.parse(readFileSync(ledgerPath, "utf8").trim());
  assert.equal(row.step, "field-trials.refresh");
  assert.equal(row.state, "ok");
  assert.deepEqual(row.siteAggregates, { state: "write-failed", week, reason: "site read token: app not configured" });
});
