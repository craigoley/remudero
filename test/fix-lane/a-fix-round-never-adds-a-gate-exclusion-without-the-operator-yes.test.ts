import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gateLooseningRefusal, mergedJudgeSettled, readPrConversation, type PrConversation } from "#src/lib/fix-round-gate-loosening.js";
import { judgeSelfServeRound, WRITE_ONLY_LEDGER_BASELINE } from "#src/lib/baseline-self-serve.js";
import type { Config } from "#src/lib/config.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { fixRoundTally } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { anchoredFixOutcome } from "#src/lib/fix-outcome.js";
import { harnessCommitForShellLessWorker, runFixRung } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";

const baseline = "scripts/core-read-contract-baseline.json";
const census = "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts";
const ceiling = "scripts/source-size-baseline.json";
const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
const readable: PrConversation = { body: "REPORT", instructions: [] };
const unread: PrConversation = { unreadable: "conversation unavailable" };
const map = (keys: string[], name = "EXEMPT") => `const ${name}: Readonly<Record<string, string>> = {\n${keys.map(key =>
  `  "${key}": "a lane receipt, written outside a worker run",`).join("\n")}\n};\n`;

async function round(t: TestContext, options: {
  file?: string; before?: string; after?: string; repo?: string; grant?: string[]; grantUnreadable?: boolean;
  conversation?: PrConversation[]; inherited?: boolean;
  needsScope?: string[];
  scopeHold?: Record<string, unknown>;
  bodyOnly?: boolean;
  outsideFile?: boolean;
  /** W1-T17632: run as this filed task (its run- branch) instead of the run-unfiled PR-14449. */
  filed?: string;
  /** Ledger rows an earlier round of the task left. */
  earlier?: Record<string, unknown>[];
} = {}) {
  const fixture = gitRepo({ kind: "w1-t14449" });
  t.after(() => fixture.cleanup());
  const file = options.file ?? baseline;
  const save = (path: string, text: string) => {
    mkdirSync(dirname(join(fixture.dir, path)), { recursive: true });
    writeFileSync(join(fixture.dir, path), text);
  };
  save(file, options.before ?? "[]\n");
  fixture.git("add", ".");
  fixture.git("commit", "-m", "test: seed gate");
  fixture.git("update-ref", "refs/remotes/origin/main", fixture.git("rev-parse", "HEAD"));
  save("src/fix.ts", "export const fixed = false;\n");
  fixture.git("add", ".");
  fixture.git("commit", "-m", "test: seed pr");
  const prHead = fixture.git("rev-parse", "HEAD");
  if (options.inherited) {
    save(file, '[{"route":"inherited","reason":"already on the worktree head"}]\n');
    fixture.git("add", "."); fixture.git("commit", "-m", "test: inherited work");
  }
  const start = fixture.git("rev-parse", "HEAD");
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const pushes: string[] = [];
  const gitReads: Array<{ cwd: string; args: readonly string[] }> = [];
  let stagedPaths: readonly string[] = [];
  let reads = 0, spawns = 0, prompt = "", head = start;
  const grantIssue = options.scopeHold ? String(options.scopeHold.issue_url).split("/").at(-1) : "1";
  const history: Record<string, unknown>[] = options.grant ? [
    options.scopeHold ?? { step: "fix.scope_amendment", task_id: "PR-14449", pr_number: 14449, outcome: "unfiled-escalated",
      paths: options.grant, issue_url: "https://github.com/acme/repo/issues/1", head_sha: prHead },
    { step: "panel.question_answered", task_id: "PR-14449", answer: "revise-pr", origin: `issue#${grantIssue}:operator`, bare_option: true },
  ] : [...(options.earlier ?? [])];
  const verdict = (success = false): ReviewVerdict & { headSha: string; reviewerOutcome: string } => ({
    state: success ? "success" : "failure", headSha: prHead, reviewerOutcome: success ? "success" : "failure",
    testTheater: false, summary: "repair required", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "repair", proof: "unit test: repair", met: success, reason: "repair required", proof_exec: "not_executable" }],
  });
  const result = await runFixRung({
    taskId: options.filed ?? "PR-14449", runId: "W1-T14449-fixture", task: { id: options.filed ?? "PR-14449", title: "repair",
      files: options.outsideFile ? ["src/fix.ts"] : [file, "src/fix.ts"], design: `add a reasoned baseline entry to ${file}` },
    prUrl: `https://github.com/acme/${options.repo ?? "remudero"}/pull/14449`,
    branch: options.filed ? `run-${options.filed}-1797857347054` : "run-unfiled-14449",
    worktreePath: fixture.dir, initialSessionId: "", mount, settingsFile: join(fixture.dir, "settings.json"),
    config: { root: fixture.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: verdict(),
    escalationJudge: async () => ({ decision: "deliver", reason: "the operator must decide the scope" }),
    reviewBase: { owner: "acme", repo: options.repo ?? "remudero", headCheckoutDir: fixture.dir, reviewerMount: mount },
    deps: {
      gateGit: async (cwd, args, options) => {
        gitReads.push({ cwd, args: [...args] });
        return hostWorktreeGitAsync(cwd, args, options);
      },
      spawn: async (input) => {
        spawns++; prompt = input.prompt;
        if (!options.needsScope) {
          save(file, options.after ?? '[{"route":"new","reason":"stale pin"}]\n');
          save("src/fix.ts", "export const fixed = true;\n");
        }
        return { sessionId: "fix-session", costUsd: 1, numTurns: 1,
          text: `REPORT\nFIX_OUTCOME: ${options.needsScope ? `NEEDS_SCOPE ${options.needsScope.join(",")}` : "FIXED"}\nCOMMIT_MESSAGE: fix(ci): repair gate`,
          blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } as WorkerResult;
      },
      ...(!options.bodyOnly ? { readPrConversation: async () =>
        (options.conversation ?? [readable])[Math.min(reads++, (options.conversation ?? [readable]).length - 1)]! } : {}),
      fetchPrBody: async () => "REPORT",
      push: (_wt, _branch, sha) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? prHead,
      waitForCiGreen: async () => "green",
      runReview: async () => verdict(true),
      issues: { create: () => "https://github.com/acme/repo/issues/2", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fixture.dir, "ledger.ndjson"), ledgerLines: () => {
        if (options.grantUnreadable && spawns > 0) throw new Error("authority unreadable");
        return history;
      },
      log: (step, extra) => { rows.push({ step, ...extra }); }, say: () => {}, account: result => result,
      harnessCommitForShellLessWorker: input => {
        stagedPaths = input.declaredPaths;
        return harnessCommitForShellLessWorker(input, {
        commit: () => {
          if (fixture.git("status", "--porcelain", "--untracked-files=no") === "") {
            return { committed: false, undeclared: [], reason: "no saved changes" };
          }
          fixture.git("add", "--", file, "src/fix.ts"); fixture.git("commit", "-m", "fix(ci): repair gate");
          head = fixture.git("rev-parse", "HEAD");
          return { committed: true, sha: head, undeclared: [] };
        }, ahead: () => 1,
        });
      },
    },
  });
  return { result, pushes, rows, reads, spawns, prompt, start, head, fixture, gitReads, stagedPaths };
}

test("W1-T14449 criterion 1: a gate exclusion is refused before push in core and consumer repos", async t => {
  for (const repo of ["remudero", "remudero-console"]) await t.test(repo, async t => {
    const run = await round(t, { repo });
    assert.equal(run.spawns, 1);
    assert.deepEqual(run.pushes, []);
    assert.equal(run.result.reason, "gate-loosening");
    assert.deepEqual(run.rows.find(row => row.step === "fix.commit_refused")?.files, [baseline]);
    assert.ok(run.rows.some(row => row.step === "fix.done" && row.subtype === "commit_refused"));
    assert.match(run.result.standDownReason!, /operator's yes/);
  });
});

test("W1-T14449 criterion 2: only a readable operator grant of the exact path exempts the edit", async t => {
  for (const grant of [undefined, ["scripts/"], ["scripts/*-baseline.json"], [ceiling]]) await t.test(String(grant), async t => {
    const run = await round(t, { grant });
    assert.deepEqual(run.pushes, []);
    assert.equal(run.result.reason, "gate-loosening");
  });
  await t.test("unreadable grant", async t => {
    const run = await round(t, { grant: [baseline], grantUnreadable: true });
    assert.deepEqual(run.pushes, []);
    assert.equal(run.result.reason, "gate-loosening");
  });
  await t.test("exact grant", async t => {
    const run = await round(t, { grant: [baseline] });
    assert.deepEqual(run.pushes, [run.head]);
  });
});

test("W1-T14449 criterion 3: tightening a ceiling or editing ordinary source still pushes", async t => {
  for (const options of [
    { file: ceiling, before: '{"src/fix.ts":10}\n', after: '{"src/fix.ts":9}\n' },
    { file: "src/ordinary.ts", before: "export const n = 1;\n", after: "export const n = 2;\n" },
  ]) await t.test(options.file, async t => {
    const run = await round(t, options);
    assert.deepEqual(run.pushes, [run.head]);
    assert.equal(run.result.outcome, "fixed");
    assert.match(run.prompt, /Never add a gate exclusion or baseline entry/);
    assert.ok(run.gitReads.some(read => read.args.includes("--unified=1000000")), "the new guard actually judged this allowed round");
  });
});

test("W1-T14449 criterion 4: conversation failures dispatch ordinary rounds and are retried at a gate push", async t => {
  await t.test("a custom body gateway supplies no comment authority", async t => {
    const ordinary = await round(t, { bodyOnly: true, file: "src/ordinary.ts", before: "export const n = 1;\n", after: "export const n = 2;\n" });
    assert.deepEqual(ordinary.pushes, [ordinary.head]);
    assert.equal(ordinary.spawns, 1);
    const gate = await round(t, { bodyOnly: true });
    assert.equal(gate.spawns, 1);
    assert.equal(gate.result.reason, "pr-conversation-unreadable");
    assert.deepEqual(gate.pushes, []);
    // No reader means no dispatch-time read: only the push that needs the conversation records it, once.
    assert.equal(gate.rows.filter(row => row.step === "fix.gate_read_error" && row.read === "pr_conversation").length, 1);
  });
  await t.test("ordinary", async t => {
    const run = await round(t, { file: "src/ordinary.ts", before: "export const n = 1;\n", after: "export const n = 2;\n", conversation: [unread] });
    assert.equal(run.spawns, 1);
    assert.deepEqual(run.pushes, [run.head]);
    assert.equal(run.reads, 1);
    assert.ok(run.rows.some(row => row.step === "fix.gate_read_error" && row.read === "pr_conversation"));
  });
  await t.test("still unreadable", async t => {
    const run = await round(t, { conversation: [unread] });
    assert.equal(run.spawns, 1);
    assert.equal(run.reads, 2);
    assert.equal(run.result.reason, "pr-conversation-unreadable");
    assert.deepEqual(run.pushes, []);
  });
  await t.test("recovered", async t => {
    const run = await round(t, { conversation: [unread, readable], grant: [baseline] });
    assert.equal(run.reads, 2);
    assert.deepEqual(run.pushes, [run.head]);
  });
});

test("W1-T14449 criterion 5: the diff starts at the round's own worktree head", async t => {
  const run = await round(t, { inherited: true,
    after: '[{"route":"inherited","reason":"already on the worktree head"}]\n' });
  assert.deepEqual(run.pushes, [run.head], "the baseline addition predates this round");
  assert.deepEqual(run.gitReads.find(read => read.args.includes("--unified=1000000")), {
    cwd: run.fixture.dir, args: ["diff", "--no-renames", "--text", "--unified=1000000", run.start, run.head, "--"],
  });
});

test("W1-T14449 criterion 7: adding census exemption map keys is refused before push", async t => {
  for (const name of ["EXEMPT", "allowlist", "recordOnly", "RECORD_ONLY", "baseline"]) await t.test(name, async t => {
    const run = await round(t, { file: census, before: map(["known"], name), after: map(["known", "new.receipt"], name) });
    assert.equal(run.result.reason, "census-map-key-added");
    assert.deepEqual(run.pushes, []);
    assert.deepEqual(run.rows.find(row => row.step === "fix.commit_refused")?.keys, [`${census}#new.receipt`]);
  });
});

test("W1-T14449 criterion 8: an operator grant must name the exact file and added key", async t => {
  await t.test("a key grant stages its census file outside the original PR scope", async t => {
    const file = "scripts/census-ratchet.mjs";
    const before = 'const EXEMPT = { known: "reason" };\n';
    const after = 'const EXEMPT = { known: "reason", "new.receipt": "reason" };\n';
    const request = await round(t, { file, before, needsScope: [`${file}#new.receipt`], outsideFile: true });
    const held = request.rows.find(row => row.step === "fix.scope_amendment" && row.outcome === "unfiled-escalated");
    assert.deepEqual(held?.paths, [`${file}#new.receipt`]);
    const granted = await round(t, { file, before, after, outsideFile: true, grant: [`${file}#new.receipt`], scopeHold: held });
    assert.ok(granted.stagedPaths.includes(file), "the operator's key grant reaches the real file's staging surface");
    assert.deepEqual(granted.pushes, [granted.head]);
  });
  const request = await round(t, { file: census, before: map(["known"]), needsScope: [`${census}#new.receipt`] });
  const held = request.rows.find(row => row.step === "fix.scope_amendment" && row.outcome === "unfiled-escalated");
  assert.deepEqual(held?.paths, [`${census}#new.receipt`], "the production scope question records the key the operator can grant");
  assert.equal(held?.issue_url, "https://github.com/acme/repo/issues/2");
  assert.deepEqual(request.pushes, []);
  for (const grant of [[census], [`${census}#another`], [`test/other.test.ts#new.receipt`], [`${census}#new.receipt`]]) {
    await t.test(grant[0]!, async t => {
      assert.deepEqual(anchoredFixOutcome(`FIX_OUTCOME: NEEDS_SCOPE ${grant[0]}`), { kind: "NEEDS_SCOPE", paths: grant });
      const run = await round(t, { file: census, before: map(["known"]), after: map(["known", "new.receipt"]), grant,
        ...(grant[0] === `${census}#new.receipt` ? { scopeHold: held } : {}) });
      if (grant[0] === `${census}#new.receipt`) assert.deepEqual(run.pushes, [run.head]);
      else { assert.deepEqual(run.pushes, []); assert.equal(run.result.reason, "census-map-key-added"); }
    });
  }
});

test("removed and unchanged exemption keys remain admissible", async t => {
  for (const after of [map(["known"]), map(["known", "old"]).replace("a lane receipt", "an ordinary lane receipt")]) {
    const run = await round(t, { file: census, before: map(["known", "old"]), after });
    assert.deepEqual(run.pushes, [run.head]);
  }
});

test("owner refusals are carried into the prompt and checked again before push", async t => {
  const text = "Fix lane: please do not add a baseline entry.";
  const run = await round(t, { conversation: [{ body: "REPORT", instructions: [text] }], grant: [baseline] });
  assert.match(run.prompt, /OWNER INSTRUCTIONS/);
  assert.ok(run.prompt.includes(text));
  assert.equal(run.result.reason, "owner-refusal");
  assert.deepEqual(run.pushes, []);
});

test("the conversation reader includes all eligible human comments and reports failed reads", async () => {
  const text = "Fix lane: never add an exclusion.";
  const comments = [
    { user: { login: "operator", type: "User" }, author_association: "OWNER", body: text },
    { user: { login: "author", type: "User" }, author_association: "NONE", body: text },
    { user: { login: "stranger", type: "User" }, author_association: "NONE", body: text },
    { user: { login: "fleet[bot]", type: "Bot" }, author_association: "OWNER", body: text },
  ];
  const calls: string[][] = [];
  const result = await readPrConversation("https://github.com/acme/repo/pull/1", async args => {
    calls.push(args);
    return args[0] === "pr" ? { author: { login: "author" }, body: text } : [[comments[0]], comments.slice(1)];
  });
  assert.deepEqual(result, { body: text, instructions: [text, text, text] });
  assert.ok(calls[1]!.includes("--paginate"));
  assert.ok(calls[1]!.includes("--slurp"));
  const failed = await readPrConversation("https://github.com/acme/repo/pull/1", async () => { throw new Error("denied"); });
  assert.deepEqual(failed, { unreadable: "Error: denied" });
});

test("an unreadable round diff refuses even ordinary source changes", async () => {
  const result = await gateLooseningRefusal({ worktree: "/missing-round", roundStartSha: "before", head: "after",
    git: hostWorktreeGitAsync, conversation: async () => readable, grantedPaths: async () => [] });
  assert.equal(result?.reason, "gate-diff-unreadable");
  assert.match(result!.detail, /cannot verify/);
});

test("an unreadable census map refuses with the affected file and parse error", async t => {
  const fixture = gitRepo({ kind: "w1-t14449-unreadable-map" });
  t.after(() => fixture.cleanup());
  const file = "test/fix-lane/broken-exempt-map.test.ts";
  const path = join(fixture.dir, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'const EXEMPT: Record<string, string> = { "existing": "receipt" };\n');
  fixture.git("add", file);
  fixture.git("commit", "-m", "test: seed readable map");
  const start = fixture.git("rev-parse", "HEAD");
  writeFileSync(path, 'const EXEMPT: Record<string, string> = { "added": ;\n');
  fixture.git("add", file);
  fixture.git("commit", "-m", "test: add malformed map");
  const head = fixture.git("rev-parse", "HEAD");

  const refusal = await gateLooseningRefusal({ worktree: fixture.dir, roundStartSha: start, head,
    git: hostWorktreeGitAsync, conversation: async () => readable, grantedPaths: async () => [] });

  assert.equal(refusal?.reason, "gate-diff-unreadable");
  assert.deepEqual(refusal?.files, [file]);
  assert.match(refusal?.error ?? "", /SyntaxError|Unexpected token|Unexpected character/);
  assert.match(refusal?.detail ?? "", /cannot verify census maps/);
});

test("a candidate that is no commit in a readable checkout cannot be pushed, so the guard leaves it unjudged and says so", async t => {
  const fixture = gitRepo({ kind: "w1-t14449-no-commit" });
  t.after(() => fixture.cleanup());
  const start = fixture.git("rev-parse", "HEAD");
  const said: string[] = [];
  const result = await gateLooseningRefusal({ worktree: fixture.dir, roundStartSha: start, head: "0".repeat(40),
    git: hostWorktreeGitAsync, conversation: async () => readable, grantedPaths: async () => [], unjudged: why => said.push(why) });
  assert.equal(result, undefined);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /is no commit in .*git cannot push it/);
  const unreadable = await gateLooseningRefusal({ worktree: "/missing-round", roundStartSha: start, head: "0".repeat(40),
    git: hostWorktreeGitAsync, conversation: async () => readable, grantedPaths: async () => [], unjudged: why => said.push(why) });
  assert.equal(unreadable?.reason, "gate-diff-unreadable", "an unreadable checkout still refuses");
  assert.equal(said.length, 1);
});

test("W1-T14449 criterion 10: a gate path the harness merge carried from main unchanged is main's content, and any edit on top is still judged", async t => {
  const fixture = gitRepo({ kind: "w1-t14449-main-carried" });
  t.after(() => fixture.cleanup());
  const save = (text: string) => { mkdirSync(dirname(join(fixture.dir, baseline)), { recursive: true }); writeFileSync(join(fixture.dir, baseline), text); };
  const mainRow = '[{"route":"main","reason":"reviewed and merged on main"}]\n';
  save("[]\n");
  fixture.git("add", "."); fixture.git("commit", "-m", "test: seed gate");
  const base = fixture.git("rev-parse", "HEAD");
  save(mainRow);
  fixture.git("add", "."); fixture.git("commit", "-m", "test: main adds its own row");
  const main = fixture.git("rev-parse", "HEAD");
  fixture.git("checkout", "-q", "-b", "pr", base);
  writeFileSync(join(fixture.dir, "pr.txt"), "pr work\n");
  fixture.git("add", "."); fixture.git("commit", "-m", "test: pr work");
  const start = fixture.git("rev-parse", "HEAD");
  fixture.git("merge", "-q", "--no-edit", "--no-ff", main);
  const merged = fixture.git("rev-parse", "HEAD");
  const judge = (head: string, mainCarried?: { main: string; paths: ReadonlySet<string> }) => gateLooseningRefusal({
    worktree: fixture.dir, roundStartSha: start, head, git: hostWorktreeGitAsync, conversation: async () => readable,
    grantedPaths: async () => [], ...(mainCarried ? { mainCarried } : {}) });
  const carried = { main, paths: new Set([baseline]) };
  assert.equal(await gateLooseningRefusal({ worktree: fixture.dir, roundStartSha: start, head: merged, git: hostWorktreeGitAsync,
    conversation: async () => { throw new Error("main's own content needs no conversation read"); },
    grantedPaths: async () => { throw new Error("main's own content needs no grant"); }, mainCarried: carried }), undefined);
  assert.equal((await judge(merged))?.reason, "gate-loosening", "with no harness merge recorded, the row is the round's");
  assert.equal((await judge(merged, { main, paths: new Set(["scripts/other-baseline.json"]) }))?.reason, "gate-loosening",
    "only a path the harness merge staged from main is told apart");
  assert.equal((await judge(merged, { main: base, paths: carried.paths }))?.reason, "gate-loosening",
    "the candidate must hold exactly the merged main's copy");
  save('[{"route":"main","reason":"reviewed and merged on main"},{"route":"round","reason":"added by the round"}]\n');
  fixture.git("add", "."); fixture.git("commit", "-m", "test: round adds a row on top of main's");
  assert.equal((await judge(fixture.git("rev-parse", "HEAD"), carried))?.reason, "gate-loosening");
});

const parityBaseline = "scripts/console-parity-baseline.json";
const verbRow = (verb: string) => `  {\n    name: "${verb}",\n    syntax: "rmd ${verb}",\n    summary: "s",\n    detail: "d",\n  },\n`;
const verbRegistry = (verbs: string[]) => `const COMMANDS: readonly CommandSpec[] = [\n${verbs.map(verbRow).join("")}];\nexport { COMMANDS };\n`;
const parityRows = (verbs: string[]) => `{\n  "_comment": "the recorded set",\n  "uncoveredVerbs": [\n${verbs.map(verb => `    "${verb}"`).join(",\n")}\n  ]\n}\n`;

/** A PR that adds `new-verb` to COMMANDS; the round then edits the files it is given, from the PR head. */
function verbRound(t: TestContext, edits: Record<string, string>) {
  const fixture = gitRepo({ kind: "w1-t14449-merged-judge" });
  t.after(() => fixture.cleanup());
  const save = (path: string, text: string) => { mkdirSync(dirname(join(fixture.dir, path)), { recursive: true }); writeFileSync(join(fixture.dir, path), text); };
  save("src/run-task.ts", verbRegistry(["gh", "old-verb"]));
  save(parityBaseline, parityRows(["gh", "old-verb"]));
  save(baseline, "[]\n");
  fixture.git("add", "."); fixture.git("commit", "-m", "test: main");
  fixture.git("update-ref", "refs/remotes/origin/main", "HEAD");
  save("src/run-task.ts", verbRegistry(["gh", "old-verb", "new-verb"]));
  fixture.git("add", "."); fixture.git("commit", "-m", "test: the PR adds new-verb");
  const start = fixture.git("rev-parse", "HEAD");
  for (const [path, text] of Object.entries(edits)) save(path, text);
  fixture.git("add", "."); fixture.git("commit", "--allow-empty", "-m", "test: the round's edit");
  const head = fixture.git("rev-parse", "HEAD");
  const git = (cwd: string, args: string[]) => hostWorktreeGitAsync(cwd, args);
  const judge = (selfServe = async () => ({ kind: "untouched" as const }), elsewhere = true) => gateLooseningRefusal({
    worktree: fixture.dir, roundStartSha: start, head, git, conversation: async () => readable, grantedPaths: async () => [],
    ...(elsewhere ? { judgedElsewhere: (files: readonly string[]) => mergedJudgeSettled({ files, worktree: fixture.dir,
      roundStartSha: start, head, git, selfServe }) } : {}) });
  return { fixture, save, start, head, git, judge };
}

test("W1-T14449 criterion 9: a console-parity row W1-T13378 admits for the PR's own new verb lands; another row in the same file does not", async t => {
  const own = verbRound(t, { [parityBaseline]: parityRows(["gh", "new-verb", "old-verb"]) });
  assert.equal(await gateLooseningRefusal({ worktree: own.fixture.dir, roundStartSha: own.start, head: own.head, git: own.git,
    conversation: async () => { throw new Error("an admitted entry needs no conversation read"); },
    grantedPaths: async () => { throw new Error("an admitted entry needs no grant"); },
    judgedElsewhere: files => mergedJudgeSettled({ files, worktree: own.fixture.dir, roundStartSha: own.start, head: own.head,
      git: own.git, selfServe: async () => assert.fail("no self-serve ledger was touched") }) }), undefined);
  assert.equal((await own.judge(undefined, false))?.reason, "gate-loosening", "without the merged judge the row is refused");
  const other = verbRound(t, { [parityBaseline]: parityRows(["gh", "new-verb", "old-verb", "other-verb"]) });
  assert.deepEqual(await other.judge(), { reason: "gate-loosening", files: [parityBaseline],
    detail: `gate-loosening: the operator's yes naming the exact path is required before a fix-lane push: ${parityBaseline}` });
  const beside = verbRound(t, { [parityBaseline]: parityRows(["gh", "new-verb", "old-verb"]),
    [baseline]: '[{"route":"beside","reason":"not the verb row"}]\n' });
  assert.deepEqual((await beside.judge())?.files, [baseline], "the admitted file lands; another gate path is still refused");
});

test("W1-T14449 criterion 9: a recordOnly row the self-serve ledger judge admits lands; a writeOnly entry beside it is the judge's refusal", async t => {
  const ledger = (writeOnly: string[], recordOnly: Record<string, string>) =>
    `${JSON.stringify({ _comment: "debt only shrinks", writeOnly, recordOnly }, null, 2)}\n`;
  const before = ledger(["a.gone"], { "c.main_row": "nothing reads it" });
  const round = async (after: string) => {
    const r = verbRound(t, {});
    r.save(WRITE_ONLY_LEDGER_BASELINE, before);
    r.save("src/lib/old.ts", 'log("a.gone", {});\nlog("c.main_row");\n');
    r.fixture.git("add", "."); r.fixture.git("commit", "-m", "test: seed ledger");
    r.fixture.git("update-ref", "refs/remotes/origin/main", "HEAD");
    const start = r.fixture.git("rev-parse", "HEAD");
    r.save(WRITE_ONLY_LEDGER_BASELINE, after);
    r.save("src/lib/new.ts", 'log("d.new_step");\n');
    r.save("src/lib/reader.ts", 'export const reads = row => row.step === "a.gone";\n');
    r.fixture.git("add", "."); r.fixture.git("commit", "-m", "test: the round's ledger edit");
    const head = r.fixture.git("rev-parse", "HEAD");
    const verdict = await judgeSelfServeRound((args, input) => hostWorktreeGitAsync(r.fixture.dir, args, input === undefined ? {} : { input }),
      { priorHead: start, nextHead: head, declaredFiles: [],
        scan: async sources => new Set(sources.flatMap(source => [...source.text.matchAll(/log\("([^"]+)"\)/g)].map(match => match[1]!))) });
    const gate = (elsewhere: boolean) => gateLooseningRefusal({ worktree: r.fixture.dir, roundStartSha: start, head, git: r.git,
      conversation: async () => readable, grantedPaths: async () => [],
      ...(elsewhere ? { judgedElsewhere: (files: readonly string[]) => mergedJudgeSettled({ files, worktree: r.fixture.dir,
        roundStartSha: start, head, git: r.git, selfServe: async () => verdict }) } : {}) });
    return { verdict, gate };
  };
  const admitted = await round(ledger([], { "c.main_row": "nothing reads it", "d.new_step": "an audit row nothing reads" }));
  assert.equal(admitted.verdict.kind, "admitted");
  assert.equal(await admitted.gate(true), undefined);
  assert.equal((await admitted.gate(false))?.reason, "gate-loosening", "without the merged judge the row is refused");
  const loosened = await round(ledger(["a.gone", "e.debt"], { "c.main_row": "nothing reads it", "d.new_step": "an audit row nothing reads" }));
  assert.equal(loosened.verdict.kind, "refused", "the judge refuses the other entry, so the push never happens");
  assert.match(loosened.verdict.kind === "refused" ? loosened.verdict.reasons.join("\n") : "", /adds e\.debt to "writeOnly"/);
});

test("frozen records and Map entries also require exact key grants", async t => {
  for (const [before, after] of [
    ['const EXEMPT = Object.freeze({ known: "reason" });', 'const EXEMPT = Object.freeze({ known: "reason", added: "reason" });'],
    ['const EXEMPT = new Map([["known", "reason"]]);', 'const EXEMPT = new Map([["known", "reason"], ["added", "reason"]]);'],
    ['const EXEMPT = new Map();', 'const EXEMPT = new Map(); EXEMPT.set("added", "reason");'],
  ]) {
    const fixture = gitRepo({ kind: "w1-t14449-map" });
    t.after(() => fixture.cleanup());
    const file = "test/census.test.ts";
    mkdirSync(join(fixture.dir, "test"));
    writeFileSync(join(fixture.dir, file), before!);
    fixture.git("add", "."); fixture.git("commit", "-m", "test: seed map");
    const start = fixture.git("rev-parse", "HEAD");
    writeFileSync(join(fixture.dir, file), after!);
    fixture.git("add", "."); fixture.git("commit", "-m", "test: add map key");
    const result = await gateLooseningRefusal({ worktree: fixture.dir, roundStartSha: start, head: "HEAD",
      git: hostWorktreeGitAsync, conversation: async () => readable, grantedPaths: async () => [] });
    assert.equal(result?.reason, "census-map-key-added");
    assert.deepEqual(result?.keys, [`${file}#added`]);
  }
});

test("the guard reads git's quoted Unicode paths without refusing ordinary source", async t => {
  const fixture = gitRepo({ kind: "w1-t14449-quoted" });
  t.after(() => fixture.cleanup());
  const file = "src/café.ts";
  mkdirSync(join(fixture.dir, "src"));
  writeFileSync(join(fixture.dir, file), "export const n = 1;\n");
  fixture.git("add", "."); fixture.git("commit", "-m", "test: seed source");
  const start = fixture.git("rev-parse", "HEAD");
  writeFileSync(join(fixture.dir, file), "export const n = 2;\n");
  fixture.git("add", "."); fixture.git("commit", "-m", "test: edit source");
  const result = await gateLooseningRefusal({ worktree: fixture.dir, roundStartSha: start, head: "HEAD",
    git: hostWorktreeGitAsync, conversation: async () => { throw new Error("ordinary source needs no conversation re-read"); },
    grantedPaths: async () => { throw new Error("ordinary source needs no grant"); } });
  assert.equal(result, undefined);
});

test("renderFixPrompt tells every round to ask before loosening a gate, and fences the owner's instructions", () => {
  const prompt = (ownerInstructions?: string[]) => renderFixPrompt({
    task: { id: "W1-T14449", title: "gate loosening", files: ["src/lib/fix-round-gate-loosening.ts"] },
    round: 1, branch: "run-W1-T14449-1", evidence: {}, ...(ownerInstructions === undefined ? {} : { ownerInstructions }),
  });
  const rule = "Never add a gate exclusion or baseline entry without the operator's explicit yes naming the exact path.";
  const unread = prompt();
  assert.ok(!unread.includes(rule), "no conversation read: the prompt is as before");
  const quiet = prompt([]);
  assert.ok(quiet.includes(rule));
  assert.match(quiet, /FIX_OUTCOME: NEEDS_SCOPE file#key/);
  assert.doesNotMatch(quiet, /OWNER INSTRUCTIONS/);
  const instruction = "Fix lane: never touch scripts/source-size-baseline.json.";
  const owned = prompt([instruction]);
  const at = owned.indexOf("OWNER INSTRUCTIONS");
  assert.ok(at >= 0 && owned.indexOf(instruction, at) > at, "the owner's instruction follows its header");
});

test("W1-T17632 criterion 1: a filed task's declared files: entry grants its own non-security gate path", async t => {
  // core #23031 (W1-T16140): the fix round's edit to its own declared census script was refused as gate-loosening.
  const file = "scripts/expiring-fixture-census.mjs";
  const run = await round(t, { filed: "W1-T16140", file, before: "export const days = 1;\n", after: "export const days = 2;\n" });
  assert.deepEqual(run.pushes, [run.head], "the declared gate path lands");
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused"), false);
});

test("W1-T17632 criterion 2: the remaining gate refusals still fire", async t => {
  const edit = { before: "export const days = 1;\n", after: "export const days = 2;\n" };
  for (const [name, options] of [
    ["an undeclared gate path", { filed: "W1-T16140", file: "scripts/expiring-fixture-census.mjs", outsideFile: true, ...edit }],
    ["a declared baseline", { filed: "W1-T16140" }],
    ["a declared CI workflow", { filed: "W1-T16140", file: ".github/workflows/ci.yml", before: "on: push\n", after: "on: [push]\n" }],
    ["a declared scanner ignore file", { filed: "W1-T16140", file: ".gitleaksignore", before: "a\n", after: "a\nb\n" }],
    ["a declared security judge", { filed: "W1-T16140", file: "scripts/security-merge-producer.mjs", ...edit }],
    ["a run-unfiled PR's own declared files", { file: "scripts/expiring-fixture-census.mjs", ...edit }],
  ] as const) await t.test(name, async t => {
    const run = await round(t, options);
    assert.deepEqual(run.pushes, []);
    assert.equal(run.result.reason, "gate-loosening");
  });
});

test("W1-T18600 criterion 1: a refused gate edit is logged on its own round and the head the round began at", async t => {
  const run = await round(t, { file: "src/lib/review.ts", before: "export const a = 1;\n", after: "export const a = 2;\n", filed: "W1-T18600" });
  assert.equal(run.result.reason, "gate-loosening");
  assert.deepEqual(run.pushes, []);
  const dispatch = run.rows.find(row => row.step === "fix.dispatch")!;
  const refused = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.equal(refused.length, 1);
  assert.equal(typeof dispatch.round_id, "string");
  assert.equal(refused[0]!.round_id, dispatch.round_id);
  assert.equal(refused[0]!.head_sha, dispatch.head_sha);
  assert.equal(refused[0]!.candidate_head_sha, run.head);
  assert.notEqual(run.head, dispatch.head_sha);
  const done = run.rows.filter(row => row.step === "fix.done");
  assert.deepEqual(done.map(row => [row.round_id, row.head_sha, row.subtype]), [[dispatch.round_id, dispatch.head_sha, "commit_refused"]]);

  // The sweep's own count of the round: a refusal that spends no strike, and the second equal one stops the PR's rounds.
  const task_id = "W1-T18600";
  const first: Record<string, unknown>[] = run.rows.map(row => ({ ...row, task_id }));
  const second = first.map(row => ({ ...row, ...(row.round_id === undefined ? {} : { round_id: `${row.round_id}:again` }) }));
  const once = fixRoundTally(first, task_id, String(dispatch.head_sha), "keyword_only");
  assert.deepEqual([once.strikes, once.refusals.map(entry => entry.reason), once.repeatedRefusal], [0, ["gate-loosening"], undefined]);
  assert.equal(fixRoundTally([...first, ...second], task_id, String(dispatch.head_sha), "keyword_only").repeatedRefusal, "gate-loosening");
});

test("W1-T18600 criterion 3: the round after a refused gate edit is told which file it may not edit", async t => {
  const edit = { file: "src/lib/review.ts", before: "export const a = 1;\n", after: "export const a = 2;\n", filed: "W1-T18600" };
  const first = await round(t, edit);
  const next = await round(t, { ...edit, earlier: first.rows.map(row => ({ ...row, task_id: "W1-T18600" })) });
  assert.match(next.prompt, /LAST ROUND'S CHANGE WAS REFUSED — gate-loosening: .*src\/lib\/review\.ts/);
  assert.doesNotMatch(next.prompt, /Keep this strike's change inside/);
});

test("W1-T18600 criterion 4: invariant:the-gate-stays — a filed task's edit of the review file is still refused before push", async t => {
  const run = await round(t, { file: "src/lib/review.ts", before: "export const a = 1;\n", after: "export const a = 2;\n", filed: "W1-T18600" });
  assert.deepEqual(run.pushes, []);
  assert.equal(run.result.outcome, "stood_down");
  assert.match(run.result.standDownReason!, /operator's yes naming the exact path.*src\/lib\/review\.ts/);
});

const reviewFile = "src/lib/review.ts";
const reviewText = "// the long reason\nexport const a = 1;\nexport const b = 2;\n";

test("W1-T20416 criterion 1: a filed task's repair of comments alone in its own declared review file is pushed", async t => {
  // core #25826 and #25860 (W1-T20339): the red test needed a comment back, and the round could not save it.
  const run = await round(t, { filed: "W1-T20339", file: reviewFile, before: reviewText,
    after: "// the reason,\n// told in full\nexport const a = 1;\nexport const b = 2;\n" });
  assert.deepEqual(run.pushes, [run.head], "the comment repair lands");
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused"), false);
});

test("W1-T20416 criterion 2: the repair prompt says that comments of the declared review file may change", async t => {
  const edit = { file: reviewFile, before: reviewText, after: reviewText.replace("long", "short") };
  assert.match((await round(t, { ...edit, filed: "W1-T20339" })).prompt, /COMMENT EDITS ALLOWED: src\/lib\/review\.ts\./);
  assert.doesNotMatch((await round(t, edit)).prompt, /COMMENT EDITS ALLOWED/, "a run-unfiled PR gets no such line");
});

test("W1-T20416 criterion 3: invariant:review-code-stays-protected — every other edit of a protected file is refused", async t => {
  const comment = { before: reviewText, after: reviewText.replace("long", "short") };
  const filed = "W1-T20339";
  for (const [name, options] of [
    ["code beside a comment", { filed, file: reviewFile, before: reviewText, after: reviewText.replace("long", "short").replace("b = 2", "b = 3") }],
    ["code moved into a comment", { filed, file: reviewFile, before: reviewText, after: reviewText.replace("export const b", "// export const b") }],
    ["a string that looks like a comment", { filed, file: reviewFile, before: 'export const a = "// x";\n', after: 'export const a = "// y";\n' }],
    ["an added compiler switch", { filed, file: reviewFile, before: reviewText, after: reviewText.replace("export const b", "// @ts-expect-error\nexport const b") }],
    ["a moved coverage switch", { filed, file: reviewFile, before: `// diff-cov: process-boundary\n${reviewText}`,
      after: reviewText.replace("export const b", "// diff-cov: process-boundary\nexport const b") }],
    ["an added scanner switch", { filed, file: reviewFile, before: reviewText, after: reviewText.replace("a = 1;", "a = 1; // nosemgrep") }],
    ["a text that cannot be read to its end", { filed, file: reviewFile, before: reviewText, after: `${reviewText}/* no end\n` }],
    ["a review file that the task does not declare", { filed, file: reviewFile, outsideFile: true, ...comment }],
    ["a run-unfiled PR's own review file", { file: reviewFile, ...comment }],
    ["another protected judge", { filed, file: "scripts/security-merge-producer.mjs", ...comment }],
  ] as const) await t.test(name, async t => {
    const run = await round(t, options);
    assert.deepEqual(run.pushes, []);
    assert.equal(run.result.reason, "gate-loosening");
  });
  await t.test("the owner said never", async t => {
    const run = await round(t, { filed, file: reviewFile, ...comment,
      conversation: [readable, { body: "REPORT", instructions: ["Fix lane: never touch src/lib/review.ts."] }] });
    assert.deepEqual(run.pushes, []);
    assert.equal(run.result.reason, "owner-refusal");
  });
});
