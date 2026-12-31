/**
 * W1-T16910: review refuses a PR body's `kind: guard` that no task record declares (W1-T14627, `markUnbackedBodyGuards`).
 * The two author-time checks, `rmd check-acceptance` and the acceptance author gate, now run that same predicate, so the
 * refusal arrives before a review round is spent on it. Inputs are the bodies and records of the PRs review refused:
 * core #22223 (W1-T13418, ops record), #22213 (W1-T14032) and #21656 (run-unfiled, body only).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { renderAcceptanceBlock } from "#src/lib/plan-pr-emitter.js";
import { BODY_GUARD_UNBACKED } from "#src/lib/review.js";
import { loadPlan, type AcceptanceCriterion } from "#src/lib/plan.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The JavaScript gate has no declaration file. Keep its real import visible to test placement.
// @ts-expect-error The script is outside the repository's TypeScript project.
const gate = await import("#scripts/acceptance-author-gate.mjs") as {
  evaluateGate: (input: Record<string, unknown>) => { ok: boolean; defect?: string; message: string };
  planTaskAcceptanceResolver: (root: string) => ((id: string) => readonly AcceptanceCriterion[] | undefined) | undefined;
  planTaskFilesResolver: (root: string) => ((id: string) => readonly string[] | undefined) | undefined;
  planTrailerResolver: (root: string) => ((id: string) => boolean) | undefined;
};

// Keep this suite out of the static affected-suite importer graph of src/run-task.ts, as the W1-T14831 suite does:
// the production entry points load at runtime and are the same real implementations.
const githubTransport = await import(["#src", "lib", "github-transport.js"].join("/"));
const repoLocation = await import(["#src", "lib", "repo-location.js"].join("/"));
const spawnHelper = await import(["#src", "lib", "spawn-helper.js"].join("/"));
const runTask = await import(["#src", "run-task.js"].join("/"));
const { configureGithubInstallationBudget, githubInstallationBudget } = githubTransport;
const { writeDaemonTargetRecord } = repoLocation;
const { installSpawnHelper, installedSpawnHelper } = spawnHelper;
const { checkAcceptanceCommand } = runTask as {
  checkAcceptanceCommand: (rest: string[], deps?: Record<string, unknown>, stateDir?: () => string | undefined) => number | Promise<number>;
};

type Guarded = AcceptanceCriterion & { kind?: "guard" };
const REMEDY = "remove the body's kind line or declare the guard in the record";
const CLAUDE_FOOTER = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

// W1-T13418's acceptance exactly as its ops record carries it: three criteria, no kind on any.
const T13418 = "W1-T13418";
const T13418_TEST = "test/memory/the-usage-probe-reads-a-weekly-only-sdk-answer-and-shows-an-unreadable-read.test.ts";
const T13418_ACCEPTANCE: Guarded[] = [
  {
    claim: "An SDK usage reading that carries weekly windows and no usable five-hour window gives the daemon's probe a snapshot of those weekly windows with no session window, so no CLI fallback is spawned for it, and the usage.probe_failed row for the case names it weekly-only with the shape of the reading (key names and which of them are null, no values)",
    proof: `grep: W1-T13418 criterion 1 in ${T13418_TEST}`,
  },
  {
    claim: "While the headroom governor is disabled, a read that ends unreadable writes one daemon.headroom.unavailable row for the episode with enforced false, the count of consecutive unreadable reads and the age of the last good reading, and the next readable read ends the episode; this holds for the main loop's read and for the in-flight sampler",
    proof: `grep: W1-T13418 criterion 2 in ${T13418_TEST}`,
  },
  {
    claim: "invariant:no-reading-is-invented-and-no-percent-is-added — a reading or an output with no usable weekly percentage gives no snapshot, no case reads as 0 percent used, the change adds no percent constant and no new limit, the two CLI shapes kept as fixtures decide as on origin/main (the weekly-only panel is read, the output with no account panel is unreadable under its own reason), and with the governor enabled the degraded allowance, the park and the park ceiling decide exactly as on origin/main",
    proof: `grep: W1-T13418 criterion 3 in ${T13418_TEST}`,
  },
];
const T13418_GUARD_PROOF = T13418_ACCEPTANCE[2]!.proof;
const T13418_FILES = ["src/lib/headroom.ts", "src/run-task.ts", "src/lib/daemon.ts",
  "test/fixtures/usage/usage-weekly-only-no-session.txt", "test/fixtures/usage/usage-no-account-panel.txt", T13418_TEST];

// W1-T14032's acceptance as its record carries it (five criteria, no kind on any), and the Acceptance block core #22213
// carried, which marks criterion 4 `kind: guard`.
const T14032 = "W1-T14032";
const T14032_TEST = "test/sre/a-rejected-incident-is-not-filed-again-on-every-pass.test.ts";
const T14032_ACCEPTANCE: Guarded[] = [
  {
    claim: "On a pass whose top survivor by burn is a fingerprint whose feedback entry (in the checkout, the landing queue or on origin/main) is rejected and whose count has not doubled since its last filing, runSreLanePass still hands it to the runbook step exactly as on origin/main but does not file it: it writes no sre_lane.filed row for it, does not rewrite sre-lane-decisions.json for it, and calls neither the capture (stageFeedbackCaptureAsync, src/lib/sre-lane.ts:443) nor the suspect-commit read (:441-442) for it; it writes one sre_lane.declined row naming the fingerprint, its count and the entry id only when that count differs from the count it last declined at. At base every such pass stages a capture that returns the existing entry (src/lib/feedback.ts:1044), rewrites the store (src/lib/sre-lane.ts:449-451) and logs sre_lane.filed (:452)",
    proof: `grep: W1-T14032 criterion 1 in ${T14032_TEST}`,
  },
  {
    claim: "With a rejected, not-doubled top survivor and an unfiled second survivor, the runbook step receives the first exactly as on origin/main, and, unless the runbook holds the filing, the filing passes over the first and files the second exactly as origin/main files it when it is the top survivor, with the same entry id, raw text, store row and sre_lane.filed fields; at base the pass spends its one filing on the rejected fingerprint's no-op capture and the second is not filed while the first out-burns it",
    proof: `grep: W1-T14032 criterion 2 in ${T14032_TEST}`,
  },
  {
    claim: "A fingerprint with no feedback entry, or whose entry is open, still files exactly as on origin/main, with the same entry id, raw text, store row and sre_lane.filed fields; and a rejected fingerprint whose count has doubled since its last filing (interventionCountDoubled, :300) is still filed again under its -n<count> id",
    proof: `grep: W1-T14032 criterion 3 in ${T14032_TEST}`,
  },
  {
    claim: "invariant:only-a-rejected-fingerprint-is-passed-over — the lane's pacing (one filing a pass; filedToday and sreLaneRoom, :410-411), the open-feedback and open-task skip, W1-T14005's distinct-intervention count, the burn ordering of the pick (worstOpenIncidentSteps, :166-176), the runbook step's input (the top survivor by burn, a rejected one included, so a fast burn on a rejected fingerprint still reaches the fast-burn escalation) and its hold on the filing (:438-439) are unchanged from origin/main; only the filing passes over a rejected fingerprint whose count has not doubled",
    proof: `grep: W1-T14032 criterion 4 in ${T14032_TEST}`,
  },
  {
    claim: "The filing passes over a rejected fingerprint through declineRejectedIncident in src/lib/sre-lane.ts",
    proof: "grep: declineRejectedIncident( in src/lib/sre-lane.ts",
  },
];
const T14032_GUARD_PROOF = T14032_ACCEPTANCE[3]!.proof;
const T14032_FILES = ["src/lib/sre-lane.ts", T14032_TEST];

/** A record shard as the plan's shard files carry it (one task, YAML). */
function shard(id: string, title: string, files: string[], acceptance: Guarded[]): string {
  return stringify([{ id, title, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "high",
    origin: "operator-session#fixture", files, status: "queued", attempts: 0, acceptance }]);
}

/** A hand-written body block in the `- claim:` / `proof:` form #22223 and #22213 carried, with the hand-added kind line. */
function handBlock(criteria: Guarded[], guardProof: string): string {
  return ["## Acceptance", "", ...criteria.flatMap((c) => [
    `- claim: ${JSON.stringify(c.claim)}`,
    `  proof: ${JSON.stringify(c.proof)}`,
    ...(c.proof === guardProof ? ["  kind: guard"] : []),
  ])].join("\n");
}

/** The record rendered by the fleet's renderer, with a hand-added `kind: guard` line under the criterion whose proof is given. */
function renderedWithHandGuard(criteria: Guarded[], guardProof: string): string {
  const lines = renderAcceptanceBlock(criteria).split("\n");
  const at = lines.findIndex((line) => line.endsWith(` | ${guardProof}`) || line === `  proof: ${JSON.stringify(guardProof)}`);
  assert.ok(at > 0, "CONTROL: the rendered block carries the guard criterion's proof line");
  lines.splice(at + 1, 0, "  kind: guard");
  return lines.join("\n");
}

const prBody = (block: string, trailer?: string) =>
  ["## Why", "", "Hand build.", "", "## What changed", "", "- the change", "", block, "",
    ...(trailer ? [`Remudero-Task: ${trailer}`, ""] : []), CLAUDE_FOOTER, ""].join("\n");

/** A checkout whose daemon target and plan destination name an ops catalog, as the operator's instance does. */
function opsFixture(t: TestContext) {
  const root = ownedFixtureDir(t, "unbacked-body-guard").dir;
  const stateDir = join(root, "state");
  const planPath = join(root, "plan", "tasks.yaml");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(planPath, "[]\n");
  assert.equal(writeDaemonTargetRecord(stateDir, { owner: "fixture", repo: "public", isSelf: false, checkoutRoot: root }).written, true);
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: ["task"] }));
  return { root, stateDir, planPath };
}

/** Serve an ops catalog holding `shards` through the GitHub git-data reads the catalog reader makes. */
function serveOpsCatalog(t: TestContext, shards: Record<string, string>) {
  const repo = "repos/fixture/ops";
  const sha = (text: string) => createHash("sha1").update(text).digest("hex");
  const commit = sha(JSON.stringify(shards)), rootTree = sha(`${commit}root`), planTree = sha(`${commit}plan`), shardsTree = sha(`${commit}shards`);
  const responses = new Map<string, unknown>();
  const tree = (path: string, treeSha: string) => ({ path, sha: treeSha, type: "tree", mode: "040000" });
  const blob = (path: string, contents: string) => {
    const bytes = Buffer.from(contents);
    const blobSha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    responses.set(`${repo}/git/blobs/${blobSha}`, { sha: blobSha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    return { path, sha: blobSha, type: "blob", mode: "100644" };
  };
  responses.set(repo, { id: 16910, full_name: "fixture/ops", default_branch: "main" });
  responses.set(`${repo}/git/ref/heads/main`, { object: { type: "commit", sha: commit } });
  responses.set(`${repo}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } });
  responses.set(`${repo}/git/trees/${rootTree}`, { sha: rootTree, truncated: false, tree: [tree("plan", planTree)] });
  responses.set(`${repo}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [blob("tasks.yaml", "[]\n"), tree("tasks.d", shardsTree)] });
  responses.set(`${repo}/git/trees/${shardsTree}`, { sha: shardsTree, truncated: false,
    tree: Object.entries(shards).map(([name, text]) => blob(name, text)) });

  const previousHelper = installedSpawnHelper();
  const previousHost = process.env.GH_HOST;
  const previousBudget = githubInstallationBudget();
  process.env.GH_HOST = "github.fixture.invalid";
  configureGithubInstallationBudget({ ...previousBudget, consumers: 1, readGapMs: () => 0 });
  installSpawnHelper({
    pid: undefined, unhealthy: () => undefined, noteDirect: () => {}, stop: () => {},
    async run({ file, args = [] }: { file: string; args?: readonly string[] }) {
      const [verb, path] = args;
      assert.equal(file, "gh");
      assert.equal(verb, "api");
      assert.ok(path && responses.has(path), `unexpected GitHub read ${path}`);
      return { exitCode: 0, stdout: JSON.stringify(responses.get(path)), stderr: "", signal: null, via: "helper", sync_ms: 0 };
    },
  });
  t.after(() => {
    installSpawnHelper(previousHelper);
    configureGithubInstallationBudget(previousBudget);
    if (previousHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = previousHost;
  });
}

async function checkAcceptance(t: TestContext, args: string[], deps: Record<string, unknown>, stateDir?: () => string | undefined) {
  const output: string[] = [];
  const errors: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => output.push(line));
  const error = t.mock.method(console, "error", (line: string) => errors.push(line));
  try {
    const status = await (stateDir ? checkAcceptanceCommand(args, deps, stateDir) : checkAcceptanceCommand(args, deps));
    return { status, output, errors };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

/** Run check-acceptance on `body` with `W1-T13418`'s ops record holding `acceptance`, as an operator checkout resolves it. */
async function checkAgainstOpsRecord(t: TestContext, body: string, acceptance: Guarded[]) {
  const fixture = opsFixture(t);
  serveOpsCatalog(t, { [`${T13418}-the-usage-probe.yaml`]: shard(T13418, "usage probe", T13418_FILES, acceptance) });
  const file = join(fixture.root, "body.md");
  writeFileSync(file, body);
  return checkAcceptance(t, [file], { changedFiles: () => [] }, () => fixture.stateDir);
}

/** A PR head whose plan holds `records` and whose declared files exist, as the gate's checkout in Actions has them. */
function headCheckout(t: TestContext, records: Record<string, string>, files: Record<string, string>) {
  const root = ownedFixtureDir(t, "unbacked-body-guard-head").dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  // A head plan always declares other tasks; with none at all the gate reads the plan as unreadable.
  writeFileSync(join(root, "plan", "tasks.d", "W1-T900001-another-task.yaml"),
    shard("W1-T900001", "another task", ["src/other.ts"], [{ claim: "other", proof: "unit test: other" }]));
  for (const [name, text] of Object.entries(records)) writeFileSync(join(root, "plan", "tasks.d", name), text);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** evaluateGate with the inputs the gate's `main` computes for a PR on `root`. */
function gateOn(root: string, body: string, headRefName: string, criteriaFromHeadPlan: boolean) {
  return gate.evaluateGate({
    body, authorLogin: "cao825", headRefName, trailerResolves: gate.planTrailerResolver(root), criteriaFromHeadPlan,
    introducedTaskIds: [], trailerCommits: [], changedPaths: ["src/lib/sre-lane.ts", T14032_TEST],
    taskFilesForId: gate.planTaskFilesResolver(root), taskAcceptanceForId: gate.planTaskAcceptanceResolver(root), root,
  });
}

const T14032_HEAD_FILES = { "src/lib/sre-lane.ts": "export function declineRejectedIncident() {}\n// declineRejectedIncident(\n",
  [T14032_TEST]: 'test("W1-T14032 criterion 1: x", () => {});\n' };

// The core #21656 shape: a run-unfiled hand build whose body carried its own block, one proof marked guard, no trailer.
const UNFILED_HEAD = "run-unfiled-1796338359465";
const UNFILED_GUARD_PROOF = "unit test: the papercuts admission retry stops with its loop and leaves other gardens hourly";
const UNFILED_BODY = prBody([
  "## Acceptance",
  "",
  "- claim: papercuts retries a pass the admission deferred before its next hourly check",
  "  proof: unit test: papercuts retries a deferred pass before its next hourly check",
  "- claim: the retry stops with the garden loop, and every other garden keeps its hourly check",
  `  proof: ${UNFILED_GUARD_PROOF}`,
  "  kind: guard",
  "- claim: when the hourly check comes first papercuts uses it",
  "  proof: unit test: papercuts uses the hourly check when it comes first",
].join("\n"));

test("W1-T16910 criterion 1: check-acceptance refuses a body guard the ops record its trailer resolves to does not declare", async t => {
  // The #22223 body as the claim names it: the record rendered by the fleet's renderer, a hand kind line under criterion 3.
  const rendered = prBody(renderedWithHandGuard(T13418_ACCEPTANCE, T13418_GUARD_PROOF), T13418);
  // ...and as #22223 actually carried it: the hand-written `- claim:` / `proof:` form.
  const handWritten = prBody(handBlock(T13418_ACCEPTANCE, T13418_GUARD_PROOF), T13418);
  for (const body of [rendered, handWritten]) {
    const result = await checkAgainstOpsRecord(t, body, T13418_ACCEPTANCE);
    const printed = result.output.join("\n");
    assert.match(printed, /criteria source: W1-T13418's ops catalog shard via the body trailer/, "CONTROL: the trailer resolved the ops record");
    assert.equal(result.status, 1, printed);
    const verdict = result.output.at(-1)!;
    assert.ok(verdict.startsWith(`REFUSED by acceptance-author-gate (${BODY_GUARD_UNBACKED}): `), verdict);
    assert.ok(verdict.includes(JSON.stringify(T13418_GUARD_PROOF)), `names the guarded proof: ${verdict}`);
    assert.ok(verdict.includes(REMEDY), `names the review's remedy: ${verdict}`);
    for (const other of T13418_ACCEPTANCE.slice(0, 2)) assert.ok(!verdict.includes(other.proof), `names only the unbacked proof: ${verdict}`);
    assert.doesNotMatch(printed, /OK — the gate would judge this PR/);
  }
});

test("W1-T16910 criterion 2: a body-only PR's guard is refused by the gate and by check-acceptance", async t => {
  const root = headCheckout(t, {}, {});
  const verdict = gateOn(root, UNFILED_BODY, UNFILED_HEAD, false);
  assert.equal(verdict.ok, false, verdict.message);
  assert.equal(verdict.defect, BODY_GUARD_UNBACKED, verdict.message);
  assert.ok(verdict.message.includes(JSON.stringify(UNFILED_GUARD_PROOF)), verdict.message);
  assert.ok(verdict.message.includes(REMEDY), verdict.message);
  // CONTROL: the same body without the kind line passes, so the guard line alone is what is refused.
  const unguarded = gateOn(root, UNFILED_BODY.replace("  kind: guard\n", ""), UNFILED_HEAD, false);
  assert.equal(unguarded.ok, true, unguarded.message);

  const file = join(root, "body.md");
  writeFileSync(file, UNFILED_BODY);
  const result = await checkAcceptance(t, [file], { changedFiles: () => [] });
  const printed = result.output.join("\n");
  assert.match(printed, /criteria source: the body Acceptance: block/, "CONTROL: the body arm judged it");
  assert.equal(result.status, 1, printed);
  const line = result.output.at(-1)!;
  assert.ok(line.startsWith(`REFUSED by acceptance-author-gate (${BODY_GUARD_UNBACKED}): `), line);
  assert.ok(line.includes(JSON.stringify(UNFILED_GUARD_PROOF)), line);
});

test("W1-T16910 criterion 3: the gate judges a body guard against the head plan's record of its trailer's task", t => {
  const body = prBody(handBlock(T14032_ACCEPTANCE, T14032_GUARD_PROOF), T14032);
  const plain = headCheckout(t, { [`${T14032}-a-rejected-incident.yaml`]: shard(T14032, "rejected incident", T14032_FILES, T14032_ACCEPTANCE) },
    T14032_HEAD_FILES);
  assert.deepEqual(gate.planTaskAcceptanceResolver(plain)!(T14032), T14032_ACCEPTANCE, "CONTROL: the record resolves with no kind");
  const refused = gateOn(plain, body, `run-${T14032}-1797200000000`, true);
  assert.equal(refused.ok, false, refused.message);
  assert.equal(refused.defect, BODY_GUARD_UNBACKED, refused.message);
  assert.ok(refused.message.includes(JSON.stringify(T14032_GUARD_PROOF)), refused.message);
  assert.ok(refused.message.includes(T14032), `names the record: ${refused.message}`);
  assert.ok(refused.message.includes(REMEDY), refused.message);

  const declared = T14032_ACCEPTANCE.map((c) => c.proof === T14032_GUARD_PROOF ? { ...c, kind: "guard" as const } : c);
  const guarded = headCheckout(t, { [`${T14032}-a-rejected-incident.yaml`]: shard(T14032, "rejected incident", T14032_FILES, declared) },
    T14032_HEAD_FILES);
  const loaded = loadPlan(join(guarded, "plan", "tasks.yaml")).byId.get(T14032)?.acceptance as Guarded[] | undefined;
  assert.equal(loaded?.[3]?.kind, "guard", "CONTROL: loadPlan keeps the kind");
  const passed = gateOn(guarded, body, `run-${T14032}-1797200000000`, true);
  assert.equal(passed.ok, true, passed.message);
});

test("W1-T16910 criterion 4: a record-backed guard is never refused, and a record the gate cannot read is not judged", async t => {
  // (a) The fleet's render of a core record that declares a guard: the gate's verdict as on origin/main.
  const declared = T14032_ACCEPTANCE.map((c) => c.proof === T14032_GUARD_PROOF ? { ...c, kind: "guard" as const } : c);
  const head = headCheckout(t, { [`${T14032}-a-rejected-incident.yaml`]: shard(T14032, "rejected incident", T14032_FILES, declared) },
    T14032_HEAD_FILES);
  const fleetBody = prBody(renderAcceptanceBlock(declared), T14032);
  assert.match(fleetBody, /\n {2}kind: guard\n/, "CONTROL: the fleet's render carries the record's guard line");
  const resolved = { ok: true, message: `Remudero-Task: ${T14032} trailer present — criteria resolve from plan/tasks.yaml` };
  assert.deepEqual(gateOn(head, fleetBody, `run-${T14032}-1797200000000`, true), resolved);
  assert.deepEqual(gateOn(head, prBody(handBlock(declared, T14032_GUARD_PROOF), T14032), `run-${T14032}-1797200000000`, true), resolved);

  // (b) check-acceptance on the fleet's render of the ops record with its guard, and of a core shard: exit 0 and main's line.
  const opsDeclared = T13418_ACCEPTANCE.map((c) => c.proof === T13418_GUARD_PROOF ? { ...c, kind: "guard" as const } : c);
  const ops = await checkAgainstOpsRecord(t, prBody(renderAcceptanceBlock(opsDeclared), T13418), opsDeclared);
  assert.equal(ops.status, 0, ops.output.join("\n"));
  assert.equal(ops.output.at(-1), `OK — the gate would judge this PR from ${T13418}'s shard, not this body's block.`);
  const opsPlain = await checkAgainstOpsRecord(t, prBody(renderAcceptanceBlock(T13418_ACCEPTANCE), T13418), T13418_ACCEPTANCE);
  assert.equal(opsPlain.status, 0, opsPlain.output.join("\n"));
  assert.equal(opsPlain.output.at(-1), `OK — the gate would judge this PR from ${T13418}'s shard, not this body's block.`);
  const bodyFile = join(head, "body.md");
  writeFileSync(bodyFile, fleetBody);
  const core = await checkAcceptance(t, [bodyFile], { changedFiles: () => T14032_FILES, planPath: join(head, "plan", "tasks.yaml") });
  assert.equal(core.status, 0, core.output.join("\n"));
  assert.equal(core.output.at(-1), `OK — the gate would judge this PR from ${T14032}'s shard, not this body's block.`);

  // (c) The #22223 body in Actions: an ops trailer the head plan cannot resolve. The verdict is origin/main's, kind line
  // included, whether the resolver answers nothing or throws.
  const actions = headCheckout(t, {}, {});
  const opsBody = prBody(handBlock(T13418_ACCEPTANCE, T13418_GUARD_PROOF), T13418);
  // The verdicts origin/main returns for these inputs (measured there): the body's own block is judged, as before.
  const expected = {
    ok: false, defect: "grep-proof-target-missing",
    defects: T13418_ACCEPTANCE.slice(0, 3).map((criterion, index) => ({
      criterion: index + 1,
      proof: criterion.proof,
      defect: "grep-proof-target-missing",
      why: `criterion ${index + 1}'s grep proof names \`${T13418_TEST}\`, which does not exist at this head. ` +
        "The path is absent, not the criterion failed — it is likely stale (renamed or removed since this body was written). " +
        "Point the proof at the file's current path.",
    })),
    message: T13418_ACCEPTANCE.slice(0, 3).map((_, index) =>
      `criterion ${index + 1}'s grep proof names \`${T13418_TEST}\`, which does not exist at this head. The path is absent, not the ` +
      "criterion failed — it is likely stale (renamed or removed since this body was written). Point the proof at the file's current path.",
    ).join(" "),
  };
  const unread = gateOn(actions, opsBody, `run-${T13418}-1797200000000`, false);
  assert.deepEqual(unread, expected);
  const declaredTest = headCheckout(t, {}, { [T13418_TEST]: 'test("W1-T13418 criterion 1: x", () => {});\n' });
  assert.deepEqual(gateOn(declaredTest, opsBody, `run-${T13418}-1797200000000`, false),
    { ok: true, message: "Acceptance block is judgeable" });
  const throwing = gate.evaluateGate({
    body: opsBody, authorLogin: "cao825", headRefName: `run-${T13418}-1797200000000`, trailerResolves: () => false,
    taskFilesForId: () => undefined, taskAcceptanceForId: () => { throw new Error("ops record unreadable"); }, root: declaredTest,
  });
  assert.deepEqual(throwing, { ok: true, message: "Acceptance block is judgeable" });
});
