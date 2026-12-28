// @source-text-subject: production calls to the synchronous Inbox memo and the thread projection signature.
// @census-reads: src/**/*.ts
import assert from "node:assert/strict";
import fs, { globSync, readFileSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { parse } from "@babel/parser";
import { isCallExpression, isFunctionDeclaration, isIdentifier, isMemberExpression, isOptionalCallExpression,
  isOptionalMemberExpression, isStringLiteral, traverseFast, type CallExpression, type FunctionDeclaration } from "@babel/types";
import { updateProposalRegistry } from "#src/lib/inbox.js";
import { inboxThreadId } from "#src/lib/inbox-thread.js";
import { buildInboxThreadReadRoute, classifyAllProposalsSliced, peekClassifiedInbox, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { proposalFromJudgedShard } from "#src/lib/verify-human-judge.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PANEL = "src/lib/panel-graph.ts";
const parseSource = (source: string) => parse(source, { sourceType: "module", plugins: ["typescript"] });

test("W1-T19208 criterion 1: no src module calls classifyAllProposalsMemo outside its definition", () => {
  const name = "classifyAllProposalsMemo";
  const files = globSync("src/**/*.ts", { cwd: REPO_ROOT });
  assert.ok(files.includes(PANEL), "the scan includes the Inbox implementation");
  const definitions: string[] = [];
  const calls: string[] = [];
  for (const file of files) {
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    if (!source.includes(name)) continue;
    traverseFast(parseSource(source), (node) => {
      if (isFunctionDeclaration(node) && isIdentifier(node.id, { name })) definitions.push(file);
      if (!isCallExpression(node) && !isOptionalCallExpression(node)) return;
      const { callee } = node;
      const target = isMemberExpression(callee) || isOptionalMemberExpression(callee) ? callee.property : callee;
      if (isIdentifier(target, { name }) || isStringLiteral(target, { value: name })) calls.push(`${file}:${node.loc?.start.line}`);
    });
  }
  assert.deepEqual(definitions, [PANEL]);
  assert.deepEqual(calls, []);
});

test("W1-T19208 criterion 2: the sliced Inbox classifier still reads merge credit through the async reader", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "inbox-thread-credit");
  const task = (id: string, depends_on: string[] = []): Task => ({ id, title: id, repo: "remudero",
    depends_on, type: "implement", risk: "medium", verify: "human", status: "queued", attempts: 0 });
  const dependency = task("W1-T8");
  const ask = task("W1-T9", [dependency.id]);
  const proposal = proposalFromJudgedShard({ ...ask, rationale: "", acceptance: [], ageDays: 1, depsAllMerged: false, citedInSrc: false },
    { decision: "needs_operator", reason: "operator decision" });
  const tasks = [ask, dependency];
  const combined: Plan = { tasks, byId: new Map(tasks.map(entry => [entry.id, entry])) };
  const ts = new Date().toISOString();
  const decline = { ts, run_id: "PANEL-decline", task_id: proposal.id, step: "panel.proposal_declined", observed_state: `${ask.id}:deps=0:cited=0` };
  const credit = { ts, run_id: `MERGE-${dependency.id}`, task_id: dependency.id, step: "verdict", verdict: "merged" };
  const ledger = writeLedger([decline], { dir: join(root, "state"), rotations: [{ at: ts, rows: [credit], gz: true }] });
  updateProposalRegistry(join(ledger.dir, "inbox-proposals.json"), () => [proposal]);
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const deps: PanelGraphDeps = { root, inboxRoot: root, planPath, ledgerPath: ledger.path, inboxReferentPlan: () => combined,
    inboxMainSha: () => "a".repeat(40), statusGithub: fakeGitHub(), github: { prView: () => null },
    ratify: { approve: () => undefined, reframe: () => undefined } };
  const archive = join(ledger.dir, `ledger.${ts.replace(/[:.]/g, "-")}.ndjson.gz`);
  const readFileSyncBeforeMock = fs.readFileSync;
  let syncArchiveReads = 0;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === archive) syncArchiveReads++;
    return readFileSyncBeforeMock(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const input = Buffer.from(JSON.stringify({ threadId: inboxThreadId(proposal.id), seq: 0 }));
  const req = Object.assign(Readable.from([input]), { headers: {} });
  let status = 0;
  let response = "";
  const res = { writeHead(code: number) { status = code; return this; }, end(body: string) { response = body; } };
  await buildInboxThreadReadRoute(deps).handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, { params: {} });
  assert.deepEqual(JSON.parse(response), { ok: true });
  assert.equal(status, 200);
  const readMarkClassification = peekClassifiedInbox(deps)?.classifications.find(item => item.proposalId === proposal.id);
  assert.ok(readMarkClassification && "reopenedBecause" in readMarkClassification);
  assert.match(String(readMarkClassification.reopenedBecause), /W1-T8 have merged since you declined/);
  assert.equal(syncArchiveReads, 0, "the legacy read mark obtains archive-only credit without a synchronous archive read");

  const sliced = await classifyAllProposalsSliced({ ...deps });
  const slicedClassification = sliced.classifications.find(item => item.proposalId === proposal.id);
  assert.ok(slicedClassification && "reopenedBecause" in slicedClassification);
  assert.match(String(slicedClassification.reopenedBecause), /W1-T8 have merged since you declined/);
  assert.equal(syncArchiveReads, 0, "the sliced Inbox classifier keeps archive reads asynchronous");
});

test("W1-T19208 criterion 3: every operatorThreadItems call in panel-graph passes a classified inbox", () => {
  const name = "operatorThreadItems";
  const source = parseSource(readFileSync(join(REPO_ROOT, PANEL), "utf8"));
  const declarations: FunctionDeclaration[] = [];
  const calls: CallExpression[] = [];
  traverseFast(source, (node) => {
    if (isFunctionDeclaration(node) && isIdentifier(node.id, { name })) declarations.push(node);
    if (isCallExpression(node) && isIdentifier(node.callee, { name })) calls.push(node);
  });
  assert.equal(declarations.length, 1);
  assert.ok(calls.length > 0, "the projection has callers");
  const classification = declarations[0].params[2];
  assert.ok(isIdentifier(classification, { name: "classified" }) && !classification.optional,
    "the projection requires classification as its third argument");
  for (const call of calls) {
    const argument = call.arguments[2];
    assert.ok(argument && !isIdentifier(argument, { name: "undefined" }), `missing classification at ${PANEL}:${call.loc?.start.line}`);
  }
});
