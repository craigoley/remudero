/**
 * W1-T17653 acceptance: an "[answer to feedback#X]" entry whose parent lives in the other feedback catalog is resolved
 * by the triage lane before any worker runs. OBSERVED 2026-12-21: 34 ops answers to core incidents were grilled, and
 * each answer to such a grill was grilled again.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  decideReplyParent, resolveReplyParent, TRIAGE_REPLY_ORPHANED_STEP, TRIAGE_REPLY_PARENT_SETTLED_ELSEWHERE_STEP,
  TRIAGE_REPLY_PARENT_UNREADABLE_STEP,
} from "#src/lib/triage.js";
import { failedFireBackoff } from "#src/lib/auto-triage.js";
import { readFeedbackByCatalog } from "#src/lib/feedback.js";
import { LANDING_BRANCH } from "#src/lib/feedback-landing.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REPLY = "fb-1797871298492-256121";
const PARENT = "incident-21bb8b6adf12d785";
const REPLY_REL = `plan/feedback/${REPLY}.yaml`;
const PARENT_REL = `plan/feedback/${PARENT}.yaml`;

function entry(id: string, status: string, replyTo: string | null = null): string {
  return [`id: ${id}`, `ts: '${new Date().toISOString()}'`, `raw: "${replyTo ? `[answer to feedback#${replyTo}] dismiss` : "Incident fixture"}"`,
    "attachments: []", "origin: issue", `status: ${status}`, `reply_to: ${replyTo ?? "null"}`, "proposal_pr: null", ""].join("\n");
}

interface Catalogs {
  /** Files seeded on the public repository's main, by repository-relative path. */
  public?: Record<string, string>;
  /** Files seeded on the ops (plan destination) repository's main. */
  ops?: Record<string, string>;
}

/** A host whose daemon reads the public catalog and an ops plan destination, as the core daemon does. */
function host(t: TestContext, catalogs: Catalogs) {
  const root = ownedFixtureDir(t, "reply-parent").dir;
  const home = join(root, "home");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, installRoot: REPO_ROOT, claudeBin: "/usr/bin/true" }));
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "fixture/private-ops", kinds: ["feedback"] }));
  const seedRepo = (files: Record<string, string>, monolith: string) => {
    const origin = gitRepo({ bare: true, scope: t });
    const seed = gitRepo({ scope: t });
    mkdirSync(join(seed.dir, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(seed.dir, "plan", "tasks.yaml"), monolith);
    writeFileSync(join(seed.dir, "MASTER-PLAN.md"), "# fixture\n");
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(seed.dir, "plan", "feedback"), { recursive: true });
      writeFileSync(join(seed.dir, rel), text);
    }
    seed.git("add", "-A"); seed.git("commit", "--quiet", "--allow-empty", "-m", "chore: seed");
    seed.addRemote("origin", origin.dir); seed.git("push", "--quiet", "origin", "main");
    const clone = gitRepo({ cloneFrom: origin.dir, scope: t });
    clone.git("config", "user.name", "remudero fixture");
    clone.git("config", "user.email", "fixture@remudero.invalid");
    return { origin, clone };
  };
  const pub = seedRepo(catalogs.public ?? {},
    "- id: W1-T4\n  title: seed\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n  attempts: 0\n");
  const ops = seedRepo(catalogs.ops ?? {}, "[]\n");
  mkdirSync(join(root, "repos"), { recursive: true });
  pub.clone.git("worktree", "add", "--detach", join(root, "repos", "remudero"), "main");
  ops.clone.git("worktree", "add", "--detach", join(root, "repos", "private-ops"), "main");
  const saved = { home: process.env.HOME, path: process.env.PATH };
  process.env.HOME = home;
  t.after(() => { if (saved.home === undefined) delete process.env.HOME; else process.env.HOME = saved.home; process.env.PATH = saved.path; });
  return { root, home, saved, publicRoot: join(root, "repos", "remudero"), publicOrigin: pub.origin, opsOrigin: ops.origin };
}

/** The real `rmd triage` lane in its own Node context (it reads process-global HOME). Only the paid worker and gh are fixtures. */
function lane(t: TestContext, catalogs: Catalogs) {
  const h = host(t, catalogs);
  const shim = ghShim([{ when: "pr list", stdout: "[]" }, { when: "pulls?", stdout: "[]" }, { when: "issue list", stdout: "[]" },
    { when: "issue create", stdout: "https://github.com/fixture/private-ops/issues/1" },
    { when: "pr create", stdout: "https://github.com/fixture/private-ops/pull/1" }]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const workerCalls = join(h.root, "worker-calls.txt");
  const outcomePath = join(h.root, "command-outcome.json");
  const loader = join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs");
  assert.ok(existsSync(loader), "the real installed child loader is present");
  const child = String.raw`
    import {appendFileSync,writeFileSync} from "node:fs";
    import {triageCommand} from "#test/helpers/run-task-test.js";
    import {withLiveWritesAllowed} from "#src/lib/live-write-guard.js";
    const {root,REPO_ROOT,ID,workerCalls,outcomePath}=JSON.parse(process.env.TRIAGE_CASE_INPUT);
    let outcome;
    try {
      const code=await withLiveWritesAllowed(()=>triageCommand([ID],{
        config:{root,installRoot:REPO_ROOT,claudeBin:"/usr/bin/true"},
        lintPlanForReviewFn:async()=>({ran:true,label:"fixture",checked:1,violations:[]}),
        spawn:async(args)=>{
          let text="ALREADY_DECIDED: W1-T4 already covers this request";
          if((args.tools??[]).length===0)text="{}";
          else appendFileSync(workerCalls,"worker\n");
          return {sessionId:"fixture",costUsd:0,text,blocks:[],stderr:"",subtype:"success",isError:false,apiError:false,model:"fixture",effort:"high",tokens:{input:0,output:0,cacheRead:0,cacheCreation:0},totalCostUsd:0,billingMode:"subscription",verdict:"success",qualitySuspect:false,compactionEvents:[],childEnvKeys:[]};
        }
      }));outcome={code};
    }catch(error){outcome={error:String(error)};}
    writeFileSync(outcomePath,JSON.stringify(outcome));
  `;
  const run = (): { code?: number; error?: string } => {
    try {
      execFileSync(process.execPath, ["--import", loader, "--input-type=module", "-e", child], {
        cwd: REPO_ROOT, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, HOME: h.home, PATH: `${shim.dir}:${h.saved.path}`,
          TRIAGE_CASE_INPUT: JSON.stringify({ root: h.root, REPO_ROOT, ID: REPLY, workerCalls, outcomePath }) },
      });
      return JSON.parse(readFileSync(outcomePath, "utf8"));
    } catch (error) { return { error: String(error) }; }
  };
  const ledger = (): Array<Record<string, unknown>> => {
    const path = join(h.root, "state", "ledger.ndjson");
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
  };
  return { ...h, run, ledger,
    spawns: () => existsSync(workerCalls) ? readFileSync(workerCalls, "utf8").trim().split("\n").length : 0,
    issueCreates: () => shim.calls().filter((call) => call.includes("issue create")).length };
}

test("W1-T17653 criterion 1: a reply whose parent is answered in the other catalog settles without a grill", (t) => {
  const f = lane(t, { public: { [PARENT_REL]: entry(PARENT, "answered") }, ops: { [REPLY_REL]: entry(REPLY, "new", PARENT) } });
  const result = f.run();
  assert.equal(result.error, undefined);
  assert.equal(result.code, 0);
  assert.equal(f.spawns(), 0, "no triage worker runs for a reply whose parent is settled elsewhere");
  assert.equal(f.issueCreates(), 0, "no grill issue opens");
  assert.match(f.opsOrigin.git("show", `${LANDING_BRANCH}:${REPLY_REL}`), /status: rejected/, "the reply settles as no_task in its own catalog");
  const rows = f.ledger().filter((row) => row.step === TRIAGE_REPLY_PARENT_SETTLED_ELSEWHERE_STEP);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.parent, PARENT);
  assert.equal(rows[0]!.catalog, "the public catalog");
  assert.equal(rows[0]!.detail, `answer already applied to feedback#${PARENT} in the public catalog (status answered)`);
  assert.equal(f.ledger().filter((row) => row.step === "triage.grill_opened").length, 0);

  // A parent that still waits on a decision elsewhere is not settled: the reply triages as before.
  const waiting = decideReplyParent(PARENT, { home: { outcome: "absent", catalog: "ops" }, siblings: [{ outcome: "found", catalog: "public", status: "grilling" }] });
  assert.equal(waiting.action, "triage");
});

test("W1-T17653 criterion 2: a reply whose parent is in no catalog is rejected as orphaned", (t) => {
  const f = lane(t, { ops: { [REPLY_REL]: entry(REPLY, "new", PARENT) } });
  const result = f.run();
  assert.equal(result.error, undefined);
  assert.equal(result.code, 0);
  assert.equal(f.spawns(), 0, "no triage worker runs for an orphaned reply");
  assert.equal(f.issueCreates(), 0, "no grill issue opens");
  assert.match(f.opsOrigin.git("show", `${LANDING_BRANCH}:${REPLY_REL}`), /status: rejected/);
  const rows = f.ledger().filter((row) => row.step === TRIAGE_REPLY_ORPHANED_STEP);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.detail, `orphaned reply: feedback#${PARENT} is in no catalog`);
});

test("W1-T17653 criterion 3: an unreadable sibling catalog leaves the reply untriaged", (t) => {
  // The real catalog read: the plan destination record is unreadable, so the ops catalog cannot be checked.
  const h = host(t, { public: { [REPLY_REL]: entry(REPLY, "new", PARENT) } });
  writeFileSync(join(h.root, "state", "plan-destination.json"), "{ not json");
  const reads = readFeedbackByCatalog(h.publicRoot, REPLY, PARENT);
  assert.equal(reads.home.outcome, "absent");
  assert.deepEqual(reads.siblings.map((read) => read.outcome), ["unreadable"]);
  const disposition = resolveReplyParent(h.publicRoot, { id: REPLY, reply_to: PARENT });
  assert.equal(disposition.action, "defer", "a read failure neither rejects nor grills");
  if (disposition.action === "defer") assert.equal(disposition.step, TRIAGE_REPLY_PARENT_UNREADABLE_STEP);

  // An ops checkout whose main cannot be read is unreadable too, never absent.
  writeFileSync(join(h.root, "state", "plan-destination.json"), JSON.stringify({ repository: "fixture/private-ops", kinds: ["feedback"] }));
  const opsWorktree = join(h.root, "repos", "private-ops");
  execFileSync("git", ["-C", opsWorktree, "update-ref", "-d", "refs/remotes/origin/main"], { encoding: "utf8" });
  assert.equal(resolveReplyParent(h.publicRoot, { id: REPLY, reply_to: PARENT }).action, "defer");

  // The deferred reply backs off like any failed fire, so it cannot refire every pass.
  const now = new Date("2026-12-21T12:00:00.000Z");
  const row = { step: TRIAGE_REPLY_PARENT_UNREADABLE_STEP, task_id: `TRIAGE-${REPLY}`, run_id: `TRIAGE-${REPLY}-1`, ts: "2026-12-21T11:59:00.000Z" };
  const backoff = failedFireBackoff([row], REPLY, 30, now);
  assert.equal(backoff.failures, 1);
  assert.equal(backoff.backedOff, true);
  assert.equal(failedFireBackoff([], REPLY, 30, now).backedOff, false, "positive control: no row, no backoff");
});

test("W1-T17653 invariant: a reply whose parent is local triages as before", (t) => {
  const f = lane(t, { ops: { [PARENT_REL]: entry(PARENT, "answered"), [REPLY_REL]: entry(REPLY, "new", PARENT) } });
  const result = f.run();
  assert.equal(result.error, undefined);
  assert.equal(result.code, 0);
  assert.equal(f.spawns(), 1, "the triage worker runs as it does today");
  const steps = new Set(f.ledger().map((row) => row.step));
  for (const step of [TRIAGE_REPLY_PARENT_SETTLED_ELSEWHERE_STEP, TRIAGE_REPLY_ORPHANED_STEP, TRIAGE_REPLY_PARENT_UNREADABLE_STEP]) {
    assert.equal(steps.has(step), false, `${step} is not written for a local parent`);
  }
  assert.equal(decideReplyParent(null, { home: { outcome: "absent", catalog: "ops" }, siblings: [] }).action, "triage", "an entry that is not a reply triages as before");
});
