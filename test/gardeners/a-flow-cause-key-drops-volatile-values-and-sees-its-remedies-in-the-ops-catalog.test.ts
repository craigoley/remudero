import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { episodesOf, FLOW_LADDER, flowGardenSpec, ladderOf, reasonClass } from "#src/lib/flow-remedy-gardener.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import { opsCatalogLastGoodFile } from "#src/lib/ops-catalog-source.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 6, 12);
const ago = (hours: number, now = NOW) => new Date(now - hours * HOUR).toISOString();
const pending = (minutes: number) => `checks pending ${minutes}m (< 60m ceiling)`;
const pendingKey = "awaiting-ci:checks pending <n>m (< <n>m ceiling)";
const oldOrigin = `flow-blocker:awaiting-ci:${pending(4)}`;

function disposed(pr: number, ts: string, reason: string, blocker = "own-red", owner = "fix-lane"): LedgerRecord {
  return { step: "sweep.disposed", ts, pr_number: pr, blocker, reason, blocker_owner: owner };
}

test("a flow cause key drops minutes, task ids and run ids", () => {
  for (const minutes of [10, 4, -3]) assert.equal(reasonClass(pending(minutes)), "checks pending <n>m (< <n>m ceiling)");
  for (const id of ["W1-T12709", "W1-T13347"]) {
    assert.equal(reasonClass(`parked-pr remedy fix-on-pr (${id}): repair`), "parked-pr remedy fix-on-pr (<task>): repair");
  }
  for (const run of ["DAEMON-1795126594679:2:1795126694679", "DAEMON-<sha>:<n>:<sha>",
    "work-fix-dispatch-W1-T12709-1795126594679-abcd:1:1795126694679", "work-fix-dispatch-PR-19731-1795126594690-7981",
    "work-fix-dispatch-W1-T12709-<sha>-<n>:<n>:<sha>"]) {
    assert.equal(reasonClass(`fix needs design (round ${run})`), "fix needs design (round <run>)");
  }
  assert.equal(FLOW_LADDER.claim("own-red:fix needs design (round <run>)"), "own-red:fix needs design is cleared by its owner without manual intervention");
  for (const unit of ["ms", "s", "m", "h", "d"]) assert.equal(reasonClass(`expired in +1.5${unit}`), `expired in <n>${unit}`);
  assert.equal(reasonClass("offset -1.5, PR-23"), "offset <n>, PR-<n>");
});

test("a sibling remedy under another minute value holds its cause", () => {
  const rows = [disposed(1, ago(4), pending(10), "awaiting-ci"), disposed(1, ago(2), pending(10), "awaiting-ci"),
    disposed(2, ago(1), pending(-3), "awaiting-ci"), disposed(2, ago(0), pending(-3), "awaiting-ci")];
  const episodes = episodesOf(rows, new Map(), NOW).map(e => ({ ...e, eligible: true }));
  const read = (tasks: Parameters<typeof ladderOf>[3], records: LedgerRecord[] = []) => ladderOf(FLOW_LADDER, episodes, records, tasks, NOW);
  const remedy = { id: "W1-T9001", origin: oldOrigin, status: "queued", retired: false, files: [] };
  assert.deepEqual(read([]).next?.rung, 1);
  const merged = { ...remedy, mergedAt: ago(2) };
  const retired = { ...remedy, id: "W1-T9000", origin: `flow-blocker:awaiting-ci:${pending(8)}#r2`, retired: true };
  const held = read([remedy, retired]);
  assert.equal(held.ladder.find(r => r.cause === pendingKey)?.state, "in_progress");
  assert.equal(held.next, undefined);

  const measured = read([{ ...merged, id: "W1-T9002", origin: `flow-blocker:awaiting-ci:${pending(8)}`, mergedAt: ago(3) }, merged]);
  const effect = measured.ladder.find(r => r.cause === pendingKey)?.effect;
  assert.deepEqual([effect?.before.k, effect?.after.k], [2, 1]);
  assert.equal(measured.next, undefined);

  const receipt: LedgerRecord = { step: FLOW_LADDER.receiptStep, pr_url: "https://github.com/fixture/public/pull/99", next: { origin: oldOrigin } };
  assert.equal(read([], [receipt]).ladder[0]?.state, "in_progress");
  assert.equal(read([], [receipt, { step: "pr.terminal", pr_number: 99, state: "closed" }]).next?.rung, 1);
  assert.equal(read([], [{ step: FLOW_LADDER.escalatedStep, issue_url: "https://github.com/fixture/public/issues/100", origin: oldOrigin }]).ladder[0]?.state, "escalated");
});

test("W1-T16234 criterion 2: the latest terminal sibling under another minute value is top, not the highest rung", () => {
  const rows = [disposed(1, ago(4), pending(10), "awaiting-ci"), disposed(1, ago(2), pending(10), "awaiting-ci"),
    disposed(2, ago(1), pending(-3), "awaiting-ci"), disposed(2, ago(0), pending(-3), "awaiting-ci")];
  const episodes = episodesOf(rows, new Map(), NOW).map(e => ({ ...e, eligible: true }));
  const read = (tasks: Parameters<typeof ladderOf>[3]) => ladderOf(FLOW_LADDER, episodes, [], tasks, NOW);
  const mergedLater = { id: "W1-T9011", origin: oldOrigin, status: "queued", retired: false, files: [], mergedAt: ago(2) };
  const retiredEarlier = { id: "W1-T9010", origin: `flow-blocker:awaiting-ci:${pending(8)}#r2`, status: "blocked", retired: true,
    files: [], reopensAt: ago(10) };
  // The r2 sibling retired before the r1 sibling merged, so the merged one is measured; no rung-3 escalation follows.
  const crossed = read([retiredEarlier, mergedLater]);
  const row = crossed.ladder.find(r => r.cause === pendingKey);
  assert.deepEqual([row?.state, row?.rung, row?.effect?.before.k], ["measuring", 1, 2]);
  assert.equal(crossed.next, undefined);
  // One origin's own ladder keeps origin/main's choice: its highest rung, here retired with no date, holds the cause.
  const sameOrigin = read([{ ...retiredEarlier, origin: `${oldOrigin}#r2`, reopensAt: undefined }, mergedLater]);
  assert.deepEqual(sameOrigin.ladder.map(r => [r.cause, r.state, r.rung]), [[pendingKey, "retired", 2]]);
  assert.equal(sameOrigin.next, undefined);
});

function shard(id: string, reason: string, retired = false): string {
  return `- id: ${id}
  title: fixture remedy
  repo: remudero
  depends_on: []
  type: implement
  risk: low
  verify: human
  status: ${retired ? "blocked" : "queued"}
  origin: "flow-blocker:own-red:${reason}"
  files: [src/lib/sweep.ts]
${retired ? "  retirement: retired\n" : ""}`;
}

const REPOSITORY = "fixture/ops";
const OPS_REPO_API = `repos/${REPOSITORY}`;

type MergedPr = { body: string; headRefName: string; mergedAt: string };

/** `merged` answers the per-id PR searches; `window` is a recent merged-PR window the lookup must not depend on. */
function opsRoutes(text: string, merged: MergedPr[] = [], window: MergedPr[] = []) {
  const commit = "1".repeat(40), root = "2".repeat(40), plan = "3".repeat(40);
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  const routes = {
    [OPS_REPO_API]: { id: 42, full_name: REPOSITORY, default_branch: "main" },
    [`${OPS_REPO_API}/git/ref/heads/main`]: { object: { type: "commit", sha: commit } },
    [`${OPS_REPO_API}/git/commits/${commit}`]: { sha: commit, tree: { sha: root } },
    [`${OPS_REPO_API}/git/trees/${root}`]: { sha: root, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] },
    [`${OPS_REPO_API}/git/trees/${plan}`]: { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] },
    [`${OPS_REPO_API}/git/blobs/${blob}`]: { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") },
  };
  const searches = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [[`t${i}`, { nodes: i === 0 ? merged : [] }], [`h${i}`, { nodes: [] }]]).flat());
  return [{ when: "graphql", stdout: JSON.stringify({ data: { repository: { pullRequests: { nodes: window } }, ...searches } }) },
    ...Object.entries(routes).reverse().map(([when, body]) => ({ when, stdout: JSON.stringify(body) }))];
}

function gardenFixture(t: TestContext, reasons: string[], publicShard?: string, mergedId?: string) {
  const repo = gitRepo({ scope: t, kind: "flow-remedy-catalogs" });
  if (publicShard) {
    mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.d", "remedy.yaml"), publicShard);
    repo.git("add", "plan");
    repo.git("commit", "-qm", "chore(plan): file a public fixture remedy");
  }
  if (mergedId) repo.git("commit", "--allow-empty", "-qm", `fix: land the fixture remedy\n\nRemudero-Task: ${mergedId}`);
  repo.addRemote("origin", repo.dir);
  const now = Date.parse(repo.git("log", "-1", "--format=%cI")) + 2 * HOUR;
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir);
  const logs: Array<{ step: string; reason: unknown }> = [];
  const deps: GardenerDeps = { repoRoot: repo.dir, stateDir, clock: fixedClock(now),
    log: (step, fields) => logs.push({ step, reason: fields?.reason }),
    openWorkspace: () => assert.fail("held causes must never open a workspace") };
  const spec = flowGardenSpec(deps, {
    owner: "fixture", repo: "public", mintTaskId: () => assert.fail("held causes must never mint"),
    ledgerRecords: () => reasons.flatMap((reason, i) => [disposed(i + 1, ago(4, now), reason), disposed(i + 1, ago(1, now), reason)]),
    prOutcomes: () => new Map(reasons.map((_, i) => [i + 1, { state: "closed", at: ago(1, now) }])),
  });
  return { deps, spec, logs, read: () => spec.inventoryAsync?.() ?? spec.inventory() };
}

test("an ops-held flow remedy holds its cause and an unreadable catalog drafts nothing", async t => {
  const queued = "required checks red", merged = "proof-discrimination failed on <sha>", retired = "lint-plan failed";
  const records = shard("W1-T9001", queued) + shard("W1-T9002", merged) + shard("W1-T9003", retired, true);
  const { deps, spec, logs, read } = gardenFixture(t, [queued, merged, retired], undefined, "W1-T9002");
  const destination = join(deps.stateDir, "plan-destination.json");
  writeFileSync(destination, JSON.stringify({ repository: REPOSITORY, kinds: ["task"] }));
  await withGhShim(opsRoutes(records), async shim => {
    const live = await read();
    assert.equal(live.next, undefined);
    const byCause = new Map(live.ladder.map(row => [row.cause, row]));
    assert.equal(byCause.get(`own-red:${queued}`)?.state, "in_progress");
    assert.equal(byCause.get(`own-red:${merged}`)?.state, "measuring");
    assert.equal(byCause.get(`own-red:${merged}`)?.effect?.before.k, 2);
    assert.equal(byCause.get(`own-red:${retired}`)?.state, "retired");
    assert.ok(shim.calls().some(call => call.includes(`${OPS_REPO_API}/git/ref/heads/main`)));

    shim.addRoute({ when: OPS_REPO_API, stderr: "HTTP 500 fixture refusal", exit: 1 });
    assert.deepEqual((await read()).ladder, live.ladder);
    assert.deepEqual(logs.at(-1), { step: "flow.origins_degraded", reason: "ops-unreadable; using last good snapshot" });

    rmSync(opsCatalogLastGoodFile(deps.stateDir, REPOSITORY));
    await assert.rejects(runGardenAsync(spec, deps), /flow ops catalog unreadable: ops-unreadable/);
    assert.deepEqual(logs.at(-1), { step: "flow.origins_degraded", reason: "ops-unreadable" });

    writeFileSync(destination, "not JSON");
    await assert.rejects(async () => read(), /destination-unreadable/);
    assert.deepEqual(logs.at(-1), { step: "flow.origins_degraded", reason: "destination-unreadable" });
  });
});

test("W1-T16234 criterion 3: an ops remedy is credited from its merged public PR's exact trailer or run branch", async t => {
  const byBody = "required checks red", byBranch = "lint-plan failed", byProse = "proof-discrimination failed on <sha>";
  const records = shard("W1-T9004", byBody) + shard("W1-T9005", byBranch) + shard("W1-T9006", byProse);
  const { deps, logs, read } = gardenFixture(t, [byBody, byBranch, byProse]);
  writeFileSync(join(deps.stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: ["task"] }));
  const at = ago(2, deps.clock!.now());
  const merged = [
    { body: "fix: land it\n\nRemudero-Task: W1-T9004\n", headRefName: "hand-9004", mergedAt: at },
    { body: "fix: land it", headRefName: "run-W1-T9005-1796585527640", mergedAt: at },
    { body: "names W1-T9006 in prose\nRemudero-Task: W1-T90061\n", headRefName: "run-unfiled-1796585527640", mergedAt: at },
  ];
  await withGhShim(opsRoutes(records, merged), async shim => {
    const states = (inv: Awaited<ReturnType<typeof read>>) => Object.fromEntries(inv.ladder.map(row => [row.cause, row.state]));
    const credited = await read();
    assert.deepEqual(states(credited), {
      [`own-red:${byBody}`]: "measuring", [`own-red:${byBranch}`]: "measuring", [`own-red:${byProse}`]: "in_progress" });
    assert.equal(credited.ladder.find(row => row.cause === `own-red:${byBranch}`)?.effect?.before.k, 2);
    assert.equal(credited.next, undefined);
    assert.ok(shim.calls().some(call => call.includes("graphql") && call.includes("is:pr is:merged")));

    // An unreadable PR window credits nothing: every uncredited ops remedy still holds its cause.
    shim.addRoute({ when: "graphql", stderr: "HTTP 502 fixture refusal", exit: 1 });
    const held = await read();
    assert.deepEqual(Object.values(states(held)), ["in_progress", "in_progress", "in_progress"]);
    assert.equal(held.next, undefined);
    assert.deepEqual(logs.at(-1), { step: "flow.origins_degraded", reason: "ops-merge-credit-unreadable" });
  });
});

test("W1-T16234 criterion 3: an undated ops retirement at a higher rung holds its cause over an older merged sibling", () => {
  const rows = [disposed(1, ago(4), pending(10), "awaiting-ci"), disposed(1, ago(2), pending(10), "awaiting-ci"),
    disposed(2, ago(1), pending(-3), "awaiting-ci"), disposed(2, ago(0), pending(-3), "awaiting-ci")];
  const episodes = episodesOf(rows, new Map(), NOW).map(e => ({ ...e, eligible: true }));
  const read = (tasks: Parameters<typeof ladderOf>[3]) => ladderOf(FLOW_LADDER, episodes, [], tasks, NOW);
  // The r1 remedy merged under a minute value and measures a debit; the r2 remedy, filed under the normalised origin,
  // was retired in the ops catalog, where a retirement carries no date.
  const merged = { id: "W1-T9021", origin: oldOrigin, status: "merged", retired: false, files: [], mergedAt: ago(3) };
  const retired = { id: "W1-T9022", origin: `flow-blocker:${pendingKey}#r2`, status: "blocked", retired: true, files: [] };
  const held = read([merged, retired]);
  assert.deepEqual(held.ladder.map(r => [r.cause, r.state, r.rung]), [[pendingKey, "retired", 2]]);
  assert.equal(held.next, undefined);
  // Dated before the merge, the same retirement yields to the merged sibling, whose debit drafts the next rung.
  const dated = read([merged, { ...retired, reopensAt: ago(10) }]);
  assert.deepEqual(dated.ladder.map(r => [r.cause, r.state, r.rung]), [[pendingKey, "draft", 2]]);
});

test("W1-T16234 criterion 3: an ops remedy merged before the recent PR window is still credited by its own id", async t => {
  const byBody = "required checks red", byBranch = "lint-plan failed";
  const { deps, read } = gardenFixture(t, [byBody, byBranch]);
  writeFileSync(join(deps.stateDir, "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: ["task"] }));
  const at = ago(2, deps.clock!.now());
  const recent = Array.from({ length: 100 }, (_, i) => ({ body: `fix: other ${i}`, headRefName: `run-W1-T5${i}-1796585527640`, mergedAt: at }));
  const found = [
    { body: "fix: land it\n\nRemudero-Task: W1-T9007\n", headRefName: "hand-9007", mergedAt: at },
    { body: "fix: land it", headRefName: "run-W1-T9008-1796585527640", mergedAt: at },
  ];
  await withGhShim(opsRoutes(shard("W1-T9007", byBody) + shard("W1-T9008", byBranch), found, recent), async shim => {
    const inv = await read();
    assert.deepEqual(Object.fromEntries(inv.ladder.map(row => [row.cause, row.state])),
      { [`own-red:${byBody}`]: "measuring", [`own-red:${byBranch}`]: "measuring" });
    const lookups = shim.calls().filter(call => call.includes("graphql"));
    assert.equal(lookups.length, 1);
    assert.ok(lookups[0]!.includes('in:body \\"W1-T9007\\"') && lookups[0]!.includes("head:run-W1-T9008-"), lookups[0]);
  });
});

test("W1-T16234 criterion 4: volatile-free keys are byte-identical to the public origin keys", () => {
  for (const [raw, expected] of [
    ["review-failed:3 unmet criteria", "review-failed:<n> unmet criteria"],
    ["conflict:merge conflict (mergeState dirty)", "conflict:merge conflict (mergeState dirty)"],
    ["own-red:proof-discrimination failed on abc123def456", "own-red:proof-discrimination failed on <sha>"],
  ] as const) {
    assert.equal(reasonClass(raw), expected);
    assert.equal(reasonClass(expected), expected);
  }
});

test("W1-T16234 criterion 5: the public-only inventory holds a public remedy and drafts the same other cause", async t => {
  const held = "required checks red", candidate = "proof-discrimination failed on <sha>";
  const { read, deps, spec, logs } = gardenFixture(t, [held, candidate], shard("W1-T9001", held));
  // A bad catalog cache without a destination is irrelevant, even when there is priced work.
  writeFileSync(join(deps.stateDir, "cache"), "not a directory");
  await withGhShim([{ when: "api", exit: 1 }], async shim => {
    assert.equal(spec.inventoryAsync, undefined);
    const inv = await read();
    assert.deepEqual(inv.ladder.map(({ cause, state, rung }) => [cause, state, rung]), [
      [`own-red:${candidate}`, "draft", 1], [`own-red:${held}`, "in_progress", 1],
    ]);
    assert.equal(inv.next?.origin, `flow-blocker:own-red:${candidate}`);
    assert.deepEqual(logs, []);
    assert.deepEqual(shim.calls(), []);
  });
});
