/**
 * W1-T17896 — A TRIAGE REPLY CLOSES ONLY WHEN THE CHAIN'S EARLIER DECISION HAS EVIDENCE BEHIND IT.
 *
 * An item is `answered` as soon as any reply arrives, so that status never shows the answer was acted on. Each case writes
 * real feedback files in a public root and a plan destination checkout, then runs the production chain reader, citation
 * evidence and decision over them.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { stringify } from "yaml";

import { readFeedbackEntry, readFeedbackReplyChain, type FeedbackEntry } from "#src/lib/feedback.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as triage from "#src/lib/triage.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Seed = Partial<FeedbackEntry> & Pick<FeedbackEntry, "id" | "raw">;

function write(root: string, seed: Seed): void {
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(join(root, "plan", "feedback", `${seed.id}.yaml`), stringify({ ts: "2026-11-17T14:00:00.000Z", attachments: [],
    origin: "issue", status: "answered", reply_to: null, proposal_pr: null, answered_by: null, ...seed }));
}

const answer = (to: string, words: string): string => `[answer to feedback#${to}] ${words}`;

/** An item in the public root, answered once in the destination, where that answer was itself asked about and answered. */
function fixture(t: TestContext, seeds: { first?: Partial<Seed>; second?: string; reply?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17896-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "public");
  const ops = join(home, "repos", "zz-ops");
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(home, "repos"), { recursive: true });
  const { git } = gitRepo({ scope: t }).addWorktree(ops, "ops");
  writeFileSync(join(root, "plan", "tasks.yaml"), `- id: W1-T4\n  title: "seed"\n  repo: remudero\n  depends_on: []\n  type: implement\n`
    + `  verify: auto\n  risk: low\n  files: [src/lib/x.ts]\n  status: queued\n  attempts: 0\n  acceptance:\n`
    + `    - claim: "holds"\n      proof: "grep: holds in src/lib/x.ts"\n`);
  write(root, { id: "incident-root", raw: "a lane is missing" });
  write(ops, { id: "fb-first", raw: answer("incident-root", "add-lane"), reply_to: "incident-root", ...seeds.first });
  write(ops, { id: "fb-second", raw: answer("fb-first", seeds.second ?? "dismiss, it is not on record"), reply_to: "fb-first" });
  write(ops, { id: "fb-reply", raw: answer("fb-second", seeds.reply ?? "close it, no plan change"), reply_to: "fb-second", status: "new" });
  git("add", "-A");
  git("commit", "-q", "-m", "seed");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  const stateDir = join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: "zz-owner/zz-ops", kinds: ["task", "feedback"] }));
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: home }));
  const before = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (before === undefined) delete process.env.HOME; else process.env.HOME = before; });
  return { root, stateDir };
}

async function decide(f: { root: string; stateDir: string }, id: string, citation: string) {
  const entry = readFeedbackEntry(f.root, id);
  const evidence = await triage.catalogCitationEvidence(f.root, citation, { stateDir: f.stateDir });
  return triage.decideTriage({ verdict: { kind: "already_decided", citation }, changedFiles: [],
    citation: triage.unresolvedCitationReferents(citation, evidence),
    unapplied: triage.unappliedEarlierAnswers(entry, readFeedbackReplyChain(f.root, entry)) });
}

test("W1-T17896 criterion 1: a reply is not closed on feedback records alone while an earlier answer has nothing behind it", async (t) => {
  const f = fixture(t);
  for (const citation of ["plan/feedback/fb-second.yaml records the answered disposition", "plan/feedback/incident-root.yaml", "src/lib/x.ts", "decided earlier"]) {
    const d = await decide(f, "fb-reply", citation);
    assert.equal(d.action, "grill", `"${citation}" does not close it`);
    if (d.action !== "grill") return;
    assert.equal(d.cause, "unapplied_decision");
    assert.match(d.detail, /"add-lane" \(feedback#fb-first, 2026-11-17\)/, "the question names the earlier answer");
    assert.deepEqual(d.options.map((o) => o.label), [triage.APPLY_EARLIER_DECISION, triage.WITHDRAW_EARLIER_DECISION]);
    assert.equal(d.recommendation, triage.APPLY_EARLIER_DECISION);
  }
});

test("W1-T17896 criterion 2: a cited task or decision, or a proposal the earlier answer opened, lets the reply close", async (t) => {
  const f = fixture(t);
  for (const citation of ["W1-T4 carries it out", "MASTER-PLAN.md"]) {
    if (citation === "MASTER-PLAN.md") writeFileSync(join(f.root, "MASTER-PLAN.md"), "# plan\n");
    assert.equal((await decide(f, "fb-reply", citation)).action, "no_task", citation);
  }
  const pr = "https://github.com/zz-owner/zz-ops/pull/7";
  const proposed = fixture(t, { first: { proposal_pr: pr, status: "proposed" }, second: "withdraw-earlier-decision" });
  assert.equal((await decide(proposed, "fb-reply", "plan/feedback/fb-second.yaml")).action, "no_task");
});

test("W1-T17896 criterion 3: picking withdraw-earlier-decision ends the exchange, and only as the reply's first words", async (t) => {
  const f = fixture(t, { reply: "**withdraw-earlier-decision** drop it" });
  assert.equal((await decide(f, "fb-reply", "plan/feedback/fb-reply.yaml")).action, "no_task");
  const entry = readFeedbackEntry(f.root, "fb-reply");
  assert.match(triage.replyChainBlock(entry, readFeedbackReplyChain(f.root, entry)), /This reply drops the earlier answer\./);
  for (const reply of ["I will not pick withdraw-earlier-decision", "withdraw-earlier-decisions"]) {
    assert.equal((await decide(fixture(t, { reply }), "fb-reply", "plan/feedback/fb-reply.yaml")).action, "grill", reply);
  }
});

test("W1-T17896 criterion 4: the worker is shown the whole exchange and which answers nothing acted on", (t) => {
  const f = fixture(t);
  const entry = readFeedbackEntry(f.root, "fb-reply");
  const chain = readFeedbackReplyChain(f.root, entry);
  assert.deepEqual(chain.ancestors.map((a) => a.id), ["fb-second", "fb-first", "incident-root"], "read across both catalogs");
  const block = triage.replyChainBlock(entry, chain);
  assert.ok(block.indexOf("a lane is missing") < block.indexOf("add-lane"), "oldest first");
  assert.match(block, /<untrusted_external_data source="feedback-entry"/);
  assert.match(block, /Nothing shows that these earlier answers were acted on: feedback#fb-first, feedback#fb-second\./);
  const orphan = { id: "fb-x", raw: "x", reply_to: "gone" };
  assert.match(triage.replyChainBlock(orphan, readFeedbackReplyChain(f.root, orphan)), /feedback#gone is in no catalog/);
  assert.deepEqual(readFeedbackReplyChain(f.root, { id: "fb-first", reply_to: "fb-second" }).ancestors.map((a) => a.id), ["fb-second"], "a loop ends");
});

test("W1-T17896 invariant: an entry with no earlier answer decides exactly as before", async (t) => {
  const f = fixture(t);
  const root = readFeedbackEntry(f.root, "incident-root");
  assert.equal(triage.replyChainBlock(root, readFeedbackReplyChain(f.root, root)), "");
  assert.equal((await decide(f, "incident-root", "W1-T4")).action, "no_task");
  assert.equal((await decide(f, "fb-first", "W1-T4")).action, "no_task");
  const missing = await decide(f, "incident-root", "plan/feedback/fb-nowhere.yaml");
  assert.equal(missing.action === "grill" && missing.cause, "unresolved_citation");
  const verdicts = [{ kind: "proposed", summary: "x" }] as const;
  const unapplied = [readFeedbackEntry(f.root, "fb-first")];
  for (const verdict of verdicts) {
    const input = { verdict, changedFiles: ["plan/tasks.d/W1-T5-x.yaml"] };
    assert.deepEqual(triage.decideTriage({ ...input, unapplied }), triage.decideTriage(input), "a proposal is untouched");
  }
});

/** Run the real `rmd triage` command on a reply in its own Node context; only the paid worker and gh are fixtures. */
async function triageReply(t: TestContext, verdict: string) {
  const root = ownedFixtureDir(t, "reply-evidence").dir;
  const home = join(root, "home");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, installRoot: REPO_ROOT, claudeBin: "/usr/bin/true" }));
  mkdirSync(join(root, "state"), { recursive: true });
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  mkdirSync(join(seed.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"),
    "- id: W1-T4\n  title: seed\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n  attempts: 0\n");
  writeFileSync(join(seed.dir, "MASTER-PLAN.md"), "# fixture\n");
  write(seed.dir, { id: "incident-root", raw: "a lane is missing" });
  write(seed.dir, { id: "fb-first", raw: answer("incident-root", "add-lane"), reply_to: "incident-root" });
  write(seed.dir, { id: "fb-reply", raw: answer("fb-first", "dismiss"), reply_to: "fb-first", status: "new" });
  seed.git("add", "-A"); seed.git("commit", "--quiet", "-m", "chore: seed");
  seed.addRemote("origin", origin.dir); seed.git("push", "--quiet", "origin", "main");
  const clone = gitRepo({ cloneFrom: origin.dir, scope: t });
  clone.git("config", "user.name", "remudero fixture"); clone.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root, "repos"), { recursive: true });
  // The lane finds its clone under the name this checkout's own origin gives it.
  clone.git("worktree", "add", "--detach", join(root, "repos", resolveOwnerRepoAt(REPO_ROOT).repo), "main");
  const shim = ghShim([{ when: "pr list", stdout: "[]" }, { when: "pulls?", stdout: "[]" }, { when: "issue list", stdout: "[]" },
    { when: "issue create", stdout: "https://github.com/fixture/public/issues/1" }, { when: "pr create", stdout: "https://github.com/fixture/public/pull/1" }]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const promptPath = join(root, "prompt.txt");
  const child = String.raw`
    import {writeFileSync} from "node:fs";
    import {triageCommand} from "#test/helpers/run-task-test.js";
    import {withLiveWritesAllowed} from "#src/lib/live-write-guard.js";
    const {root,REPO_ROOT,verdict,promptPath}=JSON.parse(process.env.TRIAGE_CASE_INPUT);
    await withLiveWritesAllowed(()=>triageCommand(["fb-reply"],{
      config:{root,installRoot:REPO_ROOT,claudeBin:"/usr/bin/true"},
      spawn:async(args)=>{
        const worker=(args.tools??[]).length>0;
        if(worker)writeFileSync(promptPath,args.prompt);
        const text=worker?verdict:"{}";
        return {sessionId:"fixture",costUsd:0,text,blocks:[],stderr:"",subtype:"success",isError:false,apiError:false,model:"fixture",effort:"high",tokens:{input:0,output:0,cacheRead:0,cacheCreation:0},totalCostUsd:0,billingMode:"subscription",verdict:"success",qualitySuspect:false,compactionEvents:[],childEnvKeys:[]};
      }
    }));
  `;
  await promisify(execFile)(process.execPath, ["--import", join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs"), "--input-type=module", "-e", child], {
    cwd: REPO_ROOT, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, HOME: home, PATH: `${shim.dir}:${process.env.PATH}`, TRIAGE_CASE_INPUT: JSON.stringify({ root, REPO_ROOT, verdict, promptPath }) },
  });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { prompt: readFileSync(promptPath, "utf8"), rows };
}

test("W1-T17896 criterion 5: the triage command shows its worker the exchange and asks before it drops an earlier answer", async (t) => {
  const [circular, evidenced] = await Promise.all([
    triageReply(t, "ALREADY_DECIDED: plan/feedback/fb-first.yaml records the answer"),
    triageReply(t, "ALREADY_DECIDED: W1-T4 already carries it out"),
  ]);
  assert.match(circular.prompt, /Nothing shows that these earlier answers were acted on: feedback#fb-first\./);
  const asked = circular.rows.find((row) => row.step === "triage.grill_opened");
  assert.equal(asked?.cause, "unapplied_decision", JSON.stringify(circular.rows.map((row) => row.step)));
  assert.equal(evidenced.rows.some((row) => row.step === "triage.grill_opened"), false, "a cited task closes it");
  assert.equal(evidenced.rows.some((row) => row.step === "triage.error"), false);
});
