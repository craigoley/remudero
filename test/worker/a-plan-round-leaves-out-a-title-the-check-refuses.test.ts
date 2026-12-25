/**
 * A plan repair round may propose a pull request title. The title is optional, and one the title check refuses is left out
 * rather than costing the round the plan edit it came with. Git is stubbed; the round and the title rules are the real ones.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { checkCommitMessage } from "#src/lib/commit-message.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import { runPlanScopedFixRound } from "#test/helpers/run-task-test.js";

const HEAD = "a".repeat(40), NEXT = "b".repeat(40);
const SHARD = "plan/tasks.d/W1-T5543-fixture.yaml";
const TITLE = "chore(plan): file fixture";
const COPIED = "type(plan): subject";
const BODY = `## Acceptance\n- the shard is filed | grep: id: W1-T5543 in ${SHARD}`;

/** One round whose worker ends with `report`. The final preflight refuses only a title that breaks the commit rules. */
async function round(report: string, over: { edited?: boolean; conflict?: boolean; title?: string } = {}) {
  const pushed: string[] = [], titles: string[] = [];
  const rows: Record<string, unknown>[] = [];
  let committed = false, spawned = false;
  const result = await runPlanScopedFixRound({
    pr: {
      prNumber: 9000, prUrl: "https://github.com/acme/remudero/pull/9000", headSha: HEAD, headRefName: "backlog-garden-1",
      isPlanFiling: true, checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: new Date().toISOString(), autoMergeArmed: false, body: BODY,
    },
    worktreePath: "/fixture", title: over.title ?? TITLE, body: BODY, conflict: over.conflict,
    task: { id: "PR-9000", title: "fixture", files: [SHARD] },
    deps: {
      runGit(args) {
        if (args[0] === "commit") committed = true;
        if (args[0] === "rev-parse") return committed ? NEXT : HEAD;
        if (args[0] === "status") return over.edited === false ? "" : over.conflict ? `UU ${SHARD}\0` : ` M ${SHARD}\0`;
        if (args[0] === "diff" && args.includes("--diff-filter=U")) return `${SHARD}\0`;
        if (args[0] === "grep") throw Object.assign(new Error("no match"), { status: 1 });
        return args[0] === "show" ? "- id: W1-T5543\n" : "";
      },
      preflight: async (_tree, _sha, meta) => {
        const broken = spawned ? checkCommitMessage(meta.title)[0] : undefined;
        if (broken) return { ok: false, failures: [{ check: "pr-title", firstLine: broken.message }], unreadable: [] };
        return spawned ? { ok: true, failures: [], unreadable: [] }
          : { ok: false, failures: [{ check: "lint-plan", firstLine: "rationale is missing" }], unreadable: [] };
      },
      spawn: async () => { spawned = true; return report; },
      push: async (sha) => { pushed.push(sha); },
      updateMetadata: async (meta) => { titles.push(meta.title); },
      log: (step, extra) => { rows.push({ step, ...extra }); },
    },
  });
  return { result, pushed, titles, done: rows.find((row) => row.step === "fix.done")! };
}

test("a plan round keeps its edit when the title it proposes would fail the title check", async () => {
  const report = (title: string) => `COMMIT_MESSAGE: fix(plan): supply rationale\nPR_TITLE: ${title}`;
  for (const conflict of [false, true]) {
    for (const [title, rules] of [[COPIED, "type-enum"], ["Fix the plan", "type-empty,subject-case"], [`fix(plan): ${"x".repeat(100)}`, "header-max-length"]]) {
      const { result, pushed, titles, done } = await round(report(title!), { conflict });
      assert.equal(result.outcome, "pushed", result.reason);
      assert.deepEqual(pushed, [NEXT]);
      assert.deepEqual(titles, [], "the pull request keeps the title it has");
      assert.equal(done.title_refused, rules, "the row names the rules the title broke");
    }
    const usable = await round(report("fix(plan): supply the rationale"), { conflict });
    assert.deepEqual([usable.pushed, usable.titles], [[NEXT], ["fix(plan): supply the rationale"]]);
    assert.equal("title_refused" in usable.done, false);
  }
});

test("a plan round that only proposes a refused title says which rule it broke", async () => {
  const { result, pushed, titles, done } = await round(`PR_TITLE: ${COPIED}`, { edited: false });
  assert.equal(result.outcome, "refused");
  assert.equal(result.reason, "the worker changed nothing, and its proposed PR title breaks type-enum");
  assert.deepEqual([pushed, titles, done.title_refused], [[], [], "type-enum"]);
});

test("a pull request whose own title is refused still holds the push", async () => {
  const { result, pushed } = await round(`COMMIT_MESSAGE: fix(plan): supply rationale\nPR_TITLE: ${COPIED}`, { title: "File the fixture" });
  assert.equal(result.outcome, "refused");
  assert.deepEqual(pushed, []);
});

test("the title form in the plan round's prompt passes the title check", () => {
  const prompt = renderFixPrompt({ task: { id: "PR-9000", title: "fixture", files: [SHARD] }, branch: "backlog-garden-1", round: 1,
    harnessCommits: true, evidence: { planGateFindings: [{ check: "lint-plan", firstLine: "rationale is missing" }] } });
  const shown = /^PR_TITLE: (.+)$/m.exec(prompt)?.[1];
  assert.equal(shown, "chore(plan): <lower-case subject>");
  assert.deepEqual(checkCommitMessage(shown), []);
});
