import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// Keep this integration suite out of the static affected-suite importer graph. It loads the
// production entry points at runtime while still exercising the same real implementations.
const githubTransport = await import(["#src", "lib", "github-transport.js"].join("/"));
const panelSkillRun = await import(["#src", "lib", "panel-skill-run.js"].join("/"));
const plan = await import(["#src", "lib", "plan.js"].join("/"));
const repoLocation = await import(["#src", "lib", "repo-location.js"].join("/"));
const skill = await import(["#src", "lib", "skill.js"].join("/"));
const spawnHelper = await import(["#src", "lib", "spawn-helper.js"].join("/"));
const verbTaskLookup = await import(["#src", "lib", "verb-task-lookup.js"].join("/"));
const runTask = await import(["#src", "run-task.js"].join("/"));
const { configureGithubInstallationBudget, githubInstallationBudget } = githubTransport;
const { buildRunSkillRoute } = panelSkillRun;
const { loadPlan } = plan;
const { writeDaemonTargetRecord } = repoLocation;
const { skillsDir } = skill;
const { installSpawnHelper, installedSpawnHelper } = spawnHelper;
const { catalogTasksForVerb } = verbTaskLookup;
const { checkAcceptanceCommand, inboxCommand } = runTask;

const publicId = "W1-T900831";
const opsId = "W1-T900832";
const answeredId = "W1-T900833";
const repository = "fixture/ops";

function record(id: string, label: string) {
  return {
    id, title: `${label} title`, repo: "public", type: "implement", status: "queued",
    acceptance: [{ claim: `${label} acceptance`, proof: "unit test: fixture proof" }],
    needs_input: { question: `${label} question`, asked_at: "2026-01-01T00:00:00Z" },
  };
}

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "verb-ops-tasks").dir;
  const planDir = join(root, "plan");
  const stateDir = join(root, "state");
  const planPath = join(planDir, "tasks.yaml");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  mkdirSync(join(planDir, "tasks.d"), { recursive: true });
  mkdirSync(skillsDir(root), { recursive: true });
  writeFileSync(planPath, "[]\n");
  writeFileSync(join(planDir, "tasks.d", `${publicId}.yaml`), JSON.stringify([record(publicId, "public")]));
  writeFileSync(join(skillsDir(root), "plan.yaml"),
    "tools: [Read]\npermission_profile: implement\ngrounding_sources: [plan/tasks.yaml]\noutput_contract: fixture\ngate: fixture\ntier: fixture\n");
  assert.equal(writeDaemonTargetRecord(stateDir, { owner: "fixture", repo: "public", isSelf: false, checkoutRoot: root }).written, true);
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository, kinds: ["task"] }));
  return { root, stateDir, planPath, ledgerPath, inboxRoot: root };
}

function serveOpsCatalog(t: TestContext) {
  const repo = `repos/${repository}`;
  const commit = "a".repeat(40);
  const rootTree = "b".repeat(40);
  const planTree = "c".repeat(40);
  const shardsTree = "d".repeat(40);
  const responses = new Map<string, unknown>();
  const tree = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
  const blob = (path: string, contents: string) => {
    const bytes = Buffer.from(contents);
    const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    responses.set(`${repo}/git/blobs/${sha}`, { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
    return { path, sha, type: "blob", mode: "100644" };
  };
  responses.set(repo, { id: 14831, full_name: repository, default_branch: "main" });
  responses.set(`${repo}/git/ref/heads/main`, { object: { type: "commit", sha: commit } });
  responses.set(`${repo}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } });
  responses.set(`${repo}/git/trees/${rootTree}`, { sha: rootTree, truncated: false, tree: [tree("plan", planTree)] });
  responses.set(`${repo}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [blob("tasks.yaml", "[]\n"), tree("tasks.d", shardsTree)] });
  const shards = [record(publicId, "ops duplicate"), record(opsId, "ops"), record(answeredId, "answered")];
  responses.set(`${repo}/git/trees/${shardsTree}`, { sha: shardsTree, truncated: false,
    tree: shards.map(task => blob(`${task.id}.yaml`, JSON.stringify([task]))) });

  const previousHelper = installedSpawnHelper();
  const previousHost = process.env.GH_HOST;
  const previousBudget = githubInstallationBudget();
  const calls: string[] = [];
  let readable = true;
  process.env.GH_HOST = "github.fixture.invalid";
  configureGithubInstallationBudget({ ...previousBudget, consumers: 1, readGapMs: () => 0 });
  installSpawnHelper({
    pid: undefined, unhealthy: () => undefined, noteDirect: () => {}, stop: () => {},
    async run({ file, args = [] }: { file: string; args?: readonly string[] }) {
      const [verb, path] = args;
      assert.equal(file, "gh");
      assert.equal(verb, "api");
      assert.ok(path && responses.has(path), `unexpected GitHub read ${path}`);
      calls.push(path);
      return {
        exitCode: readable ? 0 : 1, stdout: readable ? JSON.stringify(responses.get(path)) : "",
        stderr: readable ? "" : "gh: HTTP 403", signal: null, via: "helper", sync_ms: 0,
      };
    },
  });
  t.after(() => {
    installSpawnHelper(previousHelper);
    configureGithubInstallationBudget(previousBudget);
    if (previousHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = previousHost;
  });
  return { calls, refuse: () => { readable = false; } };
}

async function refine(deps: ReturnType<typeof fixture>, taskId: string) {
  const route = buildRunSkillRoute(deps);
  const input = Buffer.from(JSON.stringify({ skill: "plan", mode: "clarify", taskId }));
  const req = Object.assign(Readable.from([input]), { headers: { authorization: "Bearer fixture-write-token" } });
  let status = 0;
  let response = "";
  const res = { writeHead(code: number) { status = code; }, end(body: string) { response = body; } };
  await route.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, { params: {} });
  return { status, body: JSON.parse(response) };
}

async function report(t: TestContext, run: () => number | Promise<number>) {
  const output: string[] = [];
  const errors: string[] = [];
  const log = t.mock.method(console, "log", (line: string) => output.push(line));
  const error = t.mock.method(console, "error", (line: string) => errors.push(line));
  try {
    return { status: await run(), output: output.join("\n"), errors };
  } finally {
    log.mock.restore();
    error.mock.restore();
  }
}

test("W1-T14831 criterion 1: console Refine finds an ops-only task", async t => {
  const deps = fixture(t);
  const remote = serveOpsCatalog(t);
  const { status, body } = await refine(deps, opsId);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.taskId, opsId);
  assert.match(body.feedback.raw, /ops title/);
  assert.ok(remote.calls.includes(`repos/${repository}`));
});

test("W1-T14831 criterion 2: list public tasks first and keep them when ops is unreadable", async t => {
  const deps = fixture(t);
  const remote = serveOpsCatalog(t);
  const plan = loadPlan(deps.planPath);
  const listed: Array<{ id: string }> = await catalogTasksForVerb(plan, deps);
  assert.deepEqual(listed.map(task => task.id), [publicId, opsId, answeredId]);
  assert.equal(listed[0], plan.byId.get(publicId));
  remote.refuse();
  assert.deepEqual(await catalogTasksForVerb(plan, deps), plan.tasks);
});

test("W1-T14831 criterion 3: public Refine, acceptance and held questions keep the public record", async t => {
  const deps = fixture(t);
  const remote = serveOpsCatalog(t);
  const { status, body } = await refine(deps, publicId);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.landing, "queued");
  assert.match(body.feedback.raw, /public title/);

  const bodyFile = join(deps.root, "body.md");
  writeFileSync(bodyFile, `Remudero-Task: ${publicId}\n`);
  const checkDeps = { changedFiles: () => [] };
  const before = await report(t, () => checkAcceptanceCommand([bodyFile], { ...checkDeps, planPath: deps.planPath }));
  assert.equal(before.status, 0);
  assert.match(before.output, /public acceptance/);
  assert.deepEqual(await report(t, () => checkAcceptanceCommand([bodyFile], checkDeps, () => deps.stateDir)), before);
  assert.deepEqual(remote.calls, []);

  const runInbox = () => inboxCommand(["--dry-run"], { config: { root: deps.root, claudeBin: process.execPath } });
  const inbox = await report(t, runInbox);
  const publicGate = `  ${publicId}: public question\n    https://github.com/fixture/public/blob/main/plan/tasks.d/${publicId}.yaml`;
  assert.ok(inbox.output.includes(publicGate));
  assert.doesNotMatch(inbox.output, /ops duplicate/);
  remote.refuse();
  const publicOnly = await report(t, runInbox);
  assert.ok(publicOnly.output.includes(publicGate));
  assert.doesNotMatch(publicOnly.output, /ops question/);
});

test("the acceptance trailer and inbox read ops criteria and unanswered questions from the catalog", async t => {
  const deps = fixture(t);
  const remote = serveOpsCatalog(t);
  const bodyFile = join(deps.root, "body.md");
  writeFileSync(bodyFile, `Remudero-Task: ${opsId}\n`);
  const acceptance = await report(t, () => checkAcceptanceCommand([bodyFile], { changedFiles: () => [] }, () => deps.stateDir));
  assert.equal(acceptance.status, 0, acceptance.errors.join("\n"));
  assert.match(acceptance.output, /ops catalog shard via the body trailer/);
  assert.match(acceptance.output, /ops acceptance/);

  writeFileSync(deps.ledgerPath, `${JSON.stringify({ step: "panel.question_answered", task_id: answeredId, answer: "yes" })}\n`);
  const inbox = await report(t, () => inboxCommand(["--dry-run"], { config: { root: deps.root, claudeBin: process.execPath } }));
  assert.equal(inbox.status, 0);
  assert.match(inbox.output, /HELD FOR YOUR ANSWER \(2\)/);
  assert.ok(inbox.output.includes(`  ${opsId}: ops question`));
  assert.ok(!inbox.output.includes(answeredId));

  remote.refuse();
  writeFileSync(bodyFile, "## Acceptance\n\n- claim: body criterion\n  proof: unit test: fixture proof\n\nRemudero-Task: W1-T900834\n");
  const fallback = await report(t, () => checkAcceptanceCommand([bodyFile], {}, () => deps.stateDir));
  assert.equal(fallback.status, 0);
  assert.match(fallback.output, /body criterion/);
  assert.match(fallback.errors.join("\n"), /ops catalog unreadable/);
});
