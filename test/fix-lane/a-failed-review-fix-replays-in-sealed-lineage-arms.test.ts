import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  findBuilderTranscript, fixLineageCases, fixLineageReplayCommand, lineageSpawn, lineageWorkerArgs, otherLabFixModel, withLineageWorktree, withStagedFork,
  type FixLineagePorts, type LineageArmRequest,
} from "#src/lib/fix-lineage-replay.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { HOST_MEMORY_PRIORITY_PROPOSAL } from "#src/lib/host-memory-priority.js";
import { ledgerLivePath } from "#src/lib/ledger-union.js";
import { loadMounts, mountsPath, resolveMount } from "#src/lib/mounts.js";
import { readGoldenReplayLedger } from "#src/lib/replay-harness.js";
import { withTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const taskId = "W1-T42";
const sessionId = "3eca7fc1-6834-44a2-a69e-1d9195e158cc";
const failedHead = "f".repeat(40);
const armHead = "a".repeat(40);
const prUrl = "https://github.com/example/project/pull/42";
const decision = "d".repeat(64);
const argv = ["--since", "2026-06-01", "--task", taskId, "--confirm-spend"];
const criteria = [
  { claim: "patched", proof: "unit test: patched", met: false, reason: "guard misses an input", proof_exec: "executed_fail" },
  { claim: "unchanged behavior", proof: "unit test: still works", met: true, reason: "passing", proof_exec: "executed_pass" },
];
const posted = {
  step: "review.posted", task_id: taskId, ts: "2026-06-02T10:00:00Z", pr_url: prUrl, head_sha: failedHead, state: "failure",
  review_decision_digest: decision, decision_verdict: { summary: "one criterion failed", criteria },
  evaluator_provenance: { provider: "codex", requestedModel: "claude-alias", routedModel: "gpt-6.1-sol" },
};
const ledger = [
  { step: "implement.done", task_id: taskId, ts: "2026-06-02T09:30:00Z", provider: "claude",
    model: "claude-opus-builder", session_id: sessionId },
  { ...posted, pr_url: "https://github.com/other/project/pull/42", decision_verdict: { criteria: [] } },
  posted,
  { step: "review.finding", task_id: taskId, ts: "2026-06-02T10:00:00Z", pr_url: prUrl, head_sha: failedHead,
    review_decision_digest: decision, capture_state: "verified", mechanism: "negative inputs escape the guard" },
  { step: "fix.done", task_id: taskId, ts: "2026-06-02T10:30:00Z", repair_pr_url: prUrl, head_sha: failedHead,
    strike: 1, provider: "claude", served_model: "claude-opus-fix" },
  { ...posted, ts: "2026-06-02T11:00:00Z", state: "success" },
];

function fixture(overrides: Partial<FixLineagePorts> = {}) {
  const rows: Record<string, unknown>[] = [];
  const requests: LineageArmRequest[] = [];
  const shadows: string[][] = [];
  const output: string[] = [];
  let clock = 0;
  const ports: FixLineagePorts = {
    readRows: async steps => ledger.filter(row => steps.includes(row.step)),
    writeRow: row => { rows.push(row); },
    reservePercent: () => 10,
    capacity: async provider => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }], model: provider }),
    otherModel: provider => provider === "codex" ? "gpt-6.2-sol" : undefined,
    findings: (source, trial) => {
      const finding = source.find(row => row.step === "review.finding" && row.pr_url === trial.prUrl &&
        row.review_decision_digest === trial.review.review_decision_digest);
      return finding ? [{ criterionIndex: 1, path: "src/guard.ts", line: 7, mechanism: String(finding.mechanism), remedy: null }] : [];
    },
    transcript: () => undefined,
    prepare: async () => ({
      body: "the PR's recorded proof summary", branch: "run-W1-T42-12345", baselineFiles: ["src/guard.ts"],
      task: { id: taskId, title: "guard inputs", files: ["src/guard.ts"] },
      commitBodies: ["first commit\n\nprivate subject paragraph\n\n[remudero-context]\ndecided: validate at entry\nremaining: add proof\nfailed: none\n\nRemudero-Task: W1-T42"],
    }),
    attempt: async (_trial, request, _prepared, judge) => {
      requests.push(request);
      await judge(async () => ({ dir: "/sealed/replay", sha: armHead }), {
        provider: request.pin.provider, servedModel: request.pin.model, sessionId: "fresh-session",
        continuation: request.arm === "C" ? { mode: "resumed", reason: "same-provider", from: "claude", to: "claude" }
          : request.arm === "B" ? { mode: "fresh-handoff", reason: "session-unavailable", from: "claude", to: "claude" } : undefined,
        tokens: { input: 40, output: 10, cacheRead: 3, cacheCreation: 4 }, tokenUsageState: "observed",
        notionalCostUsd: 0.12, isError: false, apiError: false,
      });
    },
    shadow: async (_trial, _prepared, head, args) => {
      assert.equal(head.sha, armHead);
      shadows.push(args);
      return { verdict: "fail", criteria: criteria.map(c => ({ ...c, met: !c.met })) };
    },
    log: line => { output.push(line); },
    clock: clockFromMillisFn(() => clock++),
    runId: () => "test-lineage-run",
    ...overrides,
  };
  return { ports, rows, requests, shadows, output, run: () => fixLineageReplayCommand(argv, ports) };
}

test("fix-lineage-replay: refuses without the explicit opt-in flag", async () => {
  const f = fixture({ readRows: async () => assert.fail("refusal must precede reading the ledger") });
  assert.equal(await fixLineageReplayCommand(argv.slice(0, -1), f.ports), 2);
  assert.match(f.output.join("\n"), /Pass --confirm-spend/);
  assert.deepEqual(f.rows, []);
  assert.equal(await fixLineageReplayCommand(["--since", "1", "--confirm-spend"], f.ports), 2);
  assert.match(f.output.at(-1)!, /ISO date or timestamp/);
});

test("fix-lineage-replay: a case writes one row per arm with its receipt, verdict and token fields", async () => {
  await withTempDir("lineage-test", async root => {
    const path = ledgerLivePath(root);
    for (const row of ledger) appendLedger(path, { run_id: "original", ...row });
    const f = fixture({ readRows: steps => readGoldenReplayLedger(root, steps), writeRow: row => appendLedger(path, row) });
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.requests.map(r => [r.arm, r.pin.provider, r.pin.model]), [
      ["A", "claude", "claude-opus-fix"], ["B", "claude", "claude-opus-fix"], ["D", "codex", "gpt-6.2-sol"],
    ]);
    const rows = await readGoldenReplayLedger(root, ["fix.lineage_replay", "fix.lineage_replay.case"]);
    assert.deepEqual(rows.slice(0, 4).map(row => row.arm), ["A", "B", "C", "D"]);
    const b = rows[1]!;
    assert.equal(b.case_key, JSON.stringify([prUrl, failedHead, taskId]));
    assert.equal((b.continuation as { mode: string }).mode, "fresh-handoff");
    assert.equal(b.shadow_verdict, "fail");
    assert.deepEqual(b.unmet_before, [1]);
    assert.deepEqual(b.unmet_after, [2]);
    assert.deepEqual(b.regressed_criteria, [2]);
    assert.deepEqual(b.tokens, { input: 40, output: 10, cacheRead: 3, cacheCreation: 4 });
    assert.equal(b.cache_read_input_tokens, 3);
    assert.equal(b.cache_creation_input_tokens, 4);
    assert.equal(b.notional_cost_usd, 0.12);
    assert.equal(b.wall_ms, 1);
    assert.deepEqual(rows[4]?.arms_run, ["A", "B", "D"]);
    assert.equal(rows[4]?.step, "fix.lineage_replay.case");
  });
});

test("fix-lineage-replay: arm B's handoff carries the PR body and remudero-context blocks", async () => {
  const f = fixture();
  await f.run();
  const [a, b, d] = f.requests;
  assert.equal(a?.continuation, undefined);
  assert.equal(d?.continuation, undefined);
  assert.match(b?.continuation?.contextPrompt ?? "", /the PR's recorded proof summary/);
  assert.match(b?.continuation?.contextPrompt ?? "", /\[remudero-context\]\ndecided: validate at entry/);
  assert.doesNotMatch(b?.continuation?.contextPrompt ?? "", /private subject paragraph|Remudero-Task/);
  assert.match(a?.prompt ?? "", /negative inputs escape the guard/);
  assert.equal(a?.prompt, b?.prompt);
  assert.equal(a?.prompt, d?.prompt);
  assert.equal(b?.fork, undefined);
});

test("fix-lineage-replay: arm C forks an on-disk builder session and is skipped with a reason when absent", async () => {
  await withTempDir("lineage-test", async root => {
    const f = fixture({ transcript: id => findBuilderTranscript(id, root) });
    await f.run();
    assert.equal(f.rows[2]?.skipped_reason, "builder-transcript-absent");
    const project = join(root, "builder-project");
    mkdirSync(project);
    const path = join(project, `${sessionId}.jsonl`);
    writeFileSync(path, "builder transcript");
    const g = fixture({ transcript: id => findBuilderTranscript(id, root) });
    await g.run();
    assert.deepEqual(g.requests.find(req => req.arm === "C")?.fork, { sessionId, transcript: path });
    assert.equal((g.rows[2]?.continuation as { mode: string }).mode, "resumed");
    assert.deepEqual(g.rows[4]?.arms_run, ["A", "B", "C", "D"]);
  });
});

test("fix-lineage-replay: each arm is judged by a shadow review pinned to the failed review's model", async () => {
  const f = fixture({ transcript: () => "/fixture/session.jsonl" });
  await f.run();
  assert.equal(f.shadows.length, 4);
  for (const args of f.shadows) {
    assert.ok(args.includes("--reviewer-shadow"));
    assert.equal(args[args.indexOf("--reviewer-model") + 1], "codex:gpt-6.1-sol");
    assert.equal(args[args.indexOf("--calibration-head") + 1], armHead);
    assert.equal(args[args.indexOf("--execution-mode") + 1], "semantic");
    assert.ok(args.includes("claude"));
  }
});

test("fix-lineage-replay: the readout prints discordant counts and an exact McNemar p-value", async () => {
  const result = (key: string, arm: string, verdict: string) => ({
    step: "fix.lineage_replay", run_id: "one", case_key: key, arm, shadow_verdict: verdict, skipped_reason: null,
    arm_head_sha: armHead, tokens: { input: 40, output: 10, cacheRead: 3, cacheCreation: 4 }, notional_cost_usd: 0.12, wall_ms: 15,
  });
  const pairs = [["pass", "pass"], ["fail", "fail"], ["pass", "fail"], ["pass", "fail"], ["pass", "fail"], ["fail", "pass"]];
  const f = fixture({ readRows: async steps => {
    assert.deepEqual(steps, ["fix.lineage_replay"]);
    return [...pairs.flatMap(([a, b], i) => [result(String(i), "A", a!), result(String(i), "B", b!)]),
      { ...result("0", "C", "fail"), skipped_reason: "capacity-unread" },
      { ...result("0", "D", "fail"), run_id: "another" }];
  } });
  assert.equal(await fixLineageReplayCommand(["--readout"], f.ports), 0);
  assert.ok(f.output.includes("A/B | 1 | 1 | 3 | 1 | 0.625"));
  assert.ok(f.output.includes("A/C | 0 | 0 | 0 | 0 | unavailable"));
  assert.ok(f.output.includes("A/D | 0 | 0 | 0 | 0 | unavailable"));
  assert.ok(f.output.includes("A | 57 | 0.12 | 15"));
});

test("fix-lineage-replay: no arm pushes, posts or edits the live PR", async t => {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "lineage-test" });
  const root = repo.dir;
  const git = (cwd: string, args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
  writeFileSync(join(root, "fix.ts"), "failed head");
  repo.git("add", "fix.ts");
  repo.git("commit", "-m", "initial");
  const sha = repo.git("rev-parse", "HEAD");
  const trial = { ...fixLineageCases(ledger, 0, [taskId])[0]!, failedHead: sha };
  const dirs = new Set<string>();
  const f = fixture({ transcript: () => "/fixture/session.jsonl" });
  await f.run();
  for (const request of f.requests) {
    await withLineageWorktree(root, trial, sha, async ({ dir, commit }) => {
      assert.equal(dirs.has(dir), false);
      dirs.add(dir);
      assert.equal(git(dir, ["rev-parse", "HEAD"]), sha);
      const args = lineageWorkerArgs(request, dir);
      assert.equal(args.sandboxIntent, "disposable-review");
      assert.deepEqual(args.tools, ["Read", "Grep", "Glob", "Edit", "Write"]);
      assert.equal(args.env?.GH_TOKEN, "");
      assert.equal(args.env?.GITHUB_TOKEN, "");
      assert.equal(args.env?.SSH_AUTH_SOCK, "");
      writeFileSync(join(dir, "fix.ts"), "sealed arm edit");
      const head = await commit();
      assert.notEqual(head.sha, sha);
      assert.throws(() => git(dir, ["push", "origin", "HEAD:refs/heads/replay"]));
    });
  }
  assert.ok([...dirs].every(dir => !existsSync(dir)));
  assert.equal(git(root, ["for-each-ref", "--format=%(refname)"]), "refs/heads/main");
  assert.equal(readFileSync(join(root, "fix.ts"), "utf8"), "failed head");
  assert.ok(f.shadows.every(args => args.includes("--reviewer-shadow")));
});

test("fix-lineage-replay: arm C always passes forkSession and never resumes in place", async () => {
  await withTempDir("lineage-test", async root => {
    const source = join(root, "builder.jsonl");
    const projects = join(root, "projects");
    const cwd = join(root, "new-arm");
    mkdirSync(cwd);
    writeFileSync(source, "original builder bytes");
    const request = { arm: "C" as const, pin: { provider: "claude" as const, model: "sonnet" }, prompt: "fix",
      continuation: { provider: "claude" as const, contextPrompt: "builder context" }, fork: { sessionId, transcript: source } };
    // Through the spawn chokepoint (test/worker.test.ts asserts spawnWorker turns these into resume + forkSession).
    const args = lineageWorkerArgs(request, cwd);
    assert.equal(args.resumeSessionId, sessionId);
    assert.equal(args.forkSession, true);
    assert.equal("queryFn" in args, false, "the arm never brings its own SDK entry point");
    const staged = join(projects, realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
    await withStagedFork(request, cwd, async () => {
      assert.equal(readFileSync(join(staged, `${sessionId}.jsonl`), "utf8"), "original builder bytes");
      writeFileSync(join(staged, `${sessionId}.jsonl`), "changed by the launched session");
    }, projects);
    assert.equal(readFileSync(source, "utf8"), "original builder bytes");
    assert.equal(existsSync(staged), false, "the staged copy is removed once the arm settles");
    mkdirSync(staged, { recursive: true });
    await assert.rejects(withStagedFork(request, cwd, async () => undefined, projects), /builder-fork-project-dir-exists/);
    assert.equal(existsSync(staged), true, "a directory the arm did not create is never removed");
  });
});

test("fix-lineage-replay: a skipped arm is named with its reason and never substituted", async () => {
  const f = fixture({ capacity: async provider => {
    if (provider === "codex") throw new Error("capacity source offline");
    return { provider, readable: true, windows: [{ name: "weekly", usedPercent: 99 }], model: provider };
  } });
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.rows.slice(0, 4).map(row => [row.arm, row.skipped_reason, row.shadow_verdict]), [
    ["A", "claude:below-reserve", null], ["B", "claude:below-reserve", null],
    ["C", "builder-transcript-absent", null], ["D", "codex:capacity-unread", null],
  ]);
  assert.deepEqual(f.rows[4]?.arms_run, []);
  assert.deepEqual(f.requests, []);
});

test("W1-T19364 criterion 3: a replay stops before live work does and never spends Codex credits", async () => {
  // The reserve is 10%: live work still starts at 88% used, a comparison stopped at 85%.
  const used = (claude: number, codex: number, credits?: { hasCredits: boolean; unlimited: boolean; balance: number }) => fixture({
    capacity: async provider => ({ provider, readable: true, model: provider, windows: [{ name: "weekly",
      usedPercent: provider === "codex" ? codex : claude }], ...(provider === "codex" && credits ? { credits } : {}) }) as never });
  const claudeShort = used(88, 10);
  assert.equal(await claudeShort.run(), 0);
  assert.deepEqual(claudeShort.requests.map(r => r.arm), ["D"]);
  assert.equal(claudeShort.rows[0]?.skipped_reason, "claude:below-reserve");
  const onCredits = used(10, 99, { hasCredits: true, unlimited: false, balance: 50 });
  assert.equal(await onCredits.run(), 0);
  assert.deepEqual(onCredits.requests, [], "codex reviews every arm of this case");
  assert.equal(onCredits.rows[0]?.skipped_reason, "codex:below-reserve");
  assert.equal(onCredits.rows.at(-1)?.step, "fix.lineage_replay.held", "a later run finishes the case");
});

test("W1-T19364 criterion 4: every worker of a replay waits for memory behind live work, charged as its own class", async () => {
  const seen: Record<string, unknown>[] = [];
  const config = { claudeBin: "claude", root: "/root-of-host" } as never;
  const spawn = lineageSpawn((async (args: Record<string, unknown>) => { seen.push(args); return {}; }) as never, () => config);
  await spawn({ prompt: "fix", model: "claude-fix", mountProvider: "claude" } as never);
  await spawn({ prompt: "review", model: "gpt-review", mountProvider: "codex", workerClass: "review", env: { GH_TOKEN: "t", KEEP: "1" } } as never);
  assert.deepEqual(seen.map(args => [args.workerClass, args.memoryRankAs]), [["fix", "garden"], ["review", "garden"]]);
  assert.deepEqual([(seen[1]!.env as Row).GH_TOKEN, (seen[1]!.env as Row).KEEP], ["", "1"]);
  assert.equal((seen[1]!.config as { workerProviders: { codexModel: string } }).workerProviders.codexModel, "gpt-review");
  assert.equal(seen[0]!.config, config);
  const weights = HOST_MEMORY_PRIORITY_PROPOSAL.classWeight;
  assert.ok(weights.garden < Math.min(weights.review, weights.fix, weights.implement));
});

test("W1-T19443 criterion 4: arm D is pinned to the exact model the other lab serves for the repair", async () => {
  const table = loadMounts(mountsPath(REPO_ROOT));
  const mount = resolveMount(table, "fix", "medium");
  const config = { claudeBin: "claude", root: "/root-of-host" } as never;
  const claude = await otherLabFixModel("claude", mount, table.capabilities, config);
  assert.equal(claude, table.capabilities?.claudeAliasLead?.balanced, "the alias 'sonnet' never equals the id that served");
  const asked: unknown[] = [];
  const codex = (model?: string) => (async (_config: unknown, deps: Row) => {
    asked.push([deps.requestedModel, deps.requestedEffort, deps.capabilities]);
    return { provider: "codex", readable: model !== undefined, windows: [], model };
  }) as never;
  assert.equal(await otherLabFixModel("codex", mount, table.capabilities, config, codex("gpt-6-sol")), "gpt-6-sol");
  assert.deepEqual(asked, [[mount.model, mount.effort, table.capabilities]], "chosen as for a live repair, with no configured default");
  assert.equal(await otherLabFixModel("codex", mount, table.capabilities, config, codex()), undefined);
  assert.equal(await otherLabFixModel("codex", { ...mount, provider: "codex", model: "gpt-own" }, table.capabilities, config, codex("other")), "gpt-own");
  assert.equal(await otherLabFixModel("openweight" as never, mount, table.capabilities, config, codex("other")), undefined);
});
