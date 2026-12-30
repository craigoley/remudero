import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { landTaskFilesAsync, taskFilesLandingBranchAsync, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";

import { createHash } from "node:crypto";
import { productionPlanGardenOps, opsLandingInputs, planInventory, type PlanOpsCatalog, type PlanGardenAction } from "#src/lib/plan-gardener.js";
import { backlogOpsLandingInputs, type BacklogAction } from "#src/lib/backlog-gardener.js";
import { queueJudgeOpsLandingInputs, type QueueJudgeAction } from "#src/lib/queue-judge-gardener.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";

const TARGET = { owner: "acme", repo: "remudero-ops" };
const ID = "W1-T97991";
const PATH = `plan/tasks.d/${ID}-fixture.yaml`;
const GREEN: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const record = (note: string): string => `- id: ${ID}\n  title: fixture\n  type: implement\n  files: [src/example.ts]\n  acceptance:\n    - claim: fixture\n      proof: "grep: example in src/example.ts"\n  repo: remudero\n  status: queued\n  attempts: 0\n  note: ${note}\n`;

async function world(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-ops-pinned-blob-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = originWithClone(join(root, "repos", TARGET.repo), { scope: t, seed: { "plan/tasks.yaml": "[]\n", [PATH]: record("seed") } });
  const writer = gitRepo({ scope: t, cloneFrom: target.origin.dir });
  const branch = await taskFilesLandingBranchAsync(TARGET);
  const land = (inputs: TaskFileInput[], stageOnly = false) => withLiveWritesAllowed(() => landTaskFilesAsync(target.clone.dir, inputs, {
    stateRoot: root, targetRepository: TARGET, sourceRepository: { owner: "acme", repo: "remudero" },
    stageOnly, targetIsPlanDestination: true,
    gh: args => args[1] === "create" ? "https://github.com/acme/remudero-ops/pull/1" : "[]",
    planPrPreflight: async () => GREEN,
  }));
  const merge = (content: string, path = PATH): void => {
    writeFileSync(join(writer.dir, path), content);
    writer.git("add", "--", path);
    writer.git("commit", "--quiet", "-m", "chore: another writer lands an edit");
    writer.git("push", "--quiet", "origin", "HEAD:main");
  };
  return {
    root, target, land, merge,
    mainBlob: () => target.origin.git("rev-parse", `main:${PATH}`),
    landedText: () => target.origin.git("show", `${branch}:${PATH}`),
  };
}


const action: PlanGardenAction = { class: "retire", target: ID, retirement: "retired", reason: "dependency retired" };
const catalog = (blob?: string): PlanOpsCatalog => ({
  pin: "a".repeat(40), tasks: [], shards: new Map([[ID, PATH]]), sources: new Map([[PATH, record("seed")]]),
  ...(blob === undefined ? {} : { blobs: new Map([[PATH, blob]]) }),
});
const input = (blob?: string) => opsLandingInputs(catalog(blob), [action]).inputs[0]!;
const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

/** A GET-only fake GitHub api serving `files` as the ops repository's plan folder at `commit`. */
function fakeOpsApi(repository: string, commit: string, files: Record<string, string>): OpsCatalogApi {
  const blobs = new Map<string, string>();
  const put = (s: string) => { const id = sha1(`blob ${Buffer.byteLength(s)}\0${s}`); blobs.set(id, s); return id; };
  const entry = (path: string, sha: string, type = "tree") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
  const shardEntries = Object.entries(files).map(([name, s]) => entry(name, put(s), "blob"));
  const rootBlob = put("[]\n");
  const tree = sha1(`${commit}root`), plan = sha1(`${commit}plan`), shardTree = sha1(`${commit}shards`);
  const prefix = `repos/${repository}`;
  return async (path) => {
    if (path === prefix) return { id: 42, full_name: repository, default_branch: "main" };
    if (path === `${prefix}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path === `${prefix}/git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
    if (path === `${prefix}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [entry("plan", plan)] };
    if (path === `${prefix}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [entry("tasks.yaml", rootBlob, "blob"), entry("tasks.d", shardTree)] };
    if (path === `${prefix}/git/trees/${shardTree}`) return { sha: shardTree, truncated: false, tree: shardEntries };
    const sha = path.slice(`${prefix}/git/blobs/`.length), s = blobs.get(sha);
    assert.ok(path.startsWith(`${prefix}/git/blobs/`) && s !== undefined, `only recorded GET routes are permitted: ${path}`);
    return { sha, encoding: "base64", size: Buffer.byteLength(s), content: Buffer.from(s).toString("base64") };
  };
}


test("W1-T19973 criterion 1: the production ops read keys each record's pinned blob by its plan path", async t => {
  const w = await world(t);
  const pub = gitRepo({ scope: t }).dir;
  mkdirSync(join(pub, "plan"), { recursive: true });
  writeFileSync(join(pub, "plan/tasks.yaml"), "[]\n");
  const stateDir = join(w.root, "state");
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
  const pin = w.target.clone.git("rev-parse", "HEAD");
  const read = await productionPlanGardenOps({ repoRoot: pub, stateDir, stateRoot: w.root, log: () => {},
    api: fakeOpsApi("acme/remudero-ops", pin, { [PATH.slice("plan/tasks.d/".length)]: record("seed") }),
  }).read();
  assert.equal(read.outcome, "ok", JSON.stringify(read));
  if (read.outcome !== "ok") throw new Error("catalog unavailable");
  assert.deepEqual([...read.blobs!], [[PATH, w.mainBlob()]]);
  const inv = planInventory(pub, stateDir, read);
  assert.equal(inv.ops?.blobs?.get(PATH), w.mainBlob());
  assert.equal(opsLandingInputs(inv.ops!, [action]).inputs[0]?.baseBlob, w.mainBlob());
});

test("W1-T19973 criterion 2: a gardener ops edit carries the pinned blob of its record as baseBlob", () => {
  assert.equal(input("b".repeat(40)).baseBlob, "b".repeat(40));
});

test("W1-T19973 criterion 3: a backlog ops edit carries the pinned blob of its record as baseBlob", () => {
  const a: BacklogAction = { class: "place", target: ID, reason: "place in band", disposition: { kind: "band", band: 3 },
    evidence: { fanout: 0, symptoms: [], missingFiles: [], presentFiles: [], missingSymbols: [], presentSymbols: [], proofsHold: false, signature: "fixture" } };
  assert.equal(backlogOpsLandingInputs(catalog("c".repeat(40)), [a])[0]?.baseBlob, "c".repeat(40));
});

test("W1-T19973 criterion 4: a queue-judge ops edit carries the pinned blob of its record as baseBlob", () => {
  const a: QueueJudgeAction = { class: "raise", target: ID, reason: "raise", from: null, to: 1, evidence: [], signature: "0123456789abcdef",
    expectedCostOfDelay: 5, expectedOutcome: { unblocks_tasks: [], ends_incidents: [], unsticks_prs: [], starts_within: 1 }, pinned: false, heldBy: undefined };
  assert.equal(queueJudgeOpsLandingInputs(catalog("d".repeat(40)), [a], new Date())[0]?.input.baseBlob, "d".repeat(40));
});

test("W1-T19973 criterion 5: a gardener ops edit built on a pinned blob that main has moved past is refused at staging", async t => {
  const w = await world(t);
  const built = w.mainBlob();
  const edit = input(built);
  w.merge(record("another writer"));
  const result = await w.land([edit], true);
  assert.deepEqual(result.waiting, []);
  assert.deepEqual(result.refused.map(r => r.path), [PATH]);
  assert.ok(result.refused[0]?.reason.includes(built));
  assert.ok(result.refused[0]?.reason.includes(w.mainBlob()));
});

test("W1-T19973 criterion 6: a record the catalog holds no blob for carries no baseBlob, so staging still reads main", async t => {
  const w = await world(t);
  const edit = input();
  assert.equal(Object.hasOwn(edit, "baseBlob"), false);
  const missing = catalog();
  missing.blobs = new Map();
  assert.equal(Object.hasOwn(opsLandingInputs(missing, [action]).inputs[0]!, "baseBlob"), false);
  w.merge(record("new main"));
  const main = w.mainBlob();
  assert.deepEqual((await w.land([edit], true)).waiting, [PATH]);
  w.merge(record("moved again"));
  const result = await w.land([]);
  assert.deepEqual(result.setAside.map(r => r.path), [PATH]);
  assert.ok(result.setAside[0]?.reason.includes(main));
});

test("W1-T19973 criterion 7: an ops edit on main's current blob still lands unchanged", async t => {
  const w = await world(t);
  const edit = input(w.mainBlob());
  assert.deepEqual((await w.land([edit], true)).waiting, [PATH]);
  const result = await w.land([]);
  assert.deepEqual(result.refused, []);
  assert.deepEqual(result.landed, [PATH]);
  assert.equal(result.pushed, true);
  assert.equal(w.landedText(), edit.content.trimEnd());
});
