// W1-T17543 — the risk judge is shown whether each path the diff links to exists and whether each task the change
// depends on has merged, and a head it escalated without those facts is judged again.
//
// #22940 (W1-T17390) added one line to MASTER-PLAN.md linking to a heading of a forensics doc. It sat green and
// review-passed for hours: the handed-off-head judge escalated it high at 0.60 because it could not tell whether the
// link target existed or whether the dependency W1-T17389 had merged (#22795, it had). The sweep then never asked
// again. Every fixture below is shaped from that case: its patch, its heading, its escalated row's keys.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as riskJudge from "#src/lib/risk-judge.js";
import type { RiskJudgeChangeView, RiskJudgeInput, RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
// Read off the module namespace: at a base without this task the suite still loads and fails test by test.
import * as sweepModule from "#test/helpers/sweep-test.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type FactsModule = typeof import("#src/lib/risk-judge-facts.js");
const factsModule: FactsModule | undefined = await import("#src/lib/risk-judge-facts.js").catch(() => undefined);
function facts(): FactsModule {
  assert.ok(factsModule, "src/lib/risk-judge-facts.ts computes the judge's facts");
  return factsModule;
}

const TASK = "W1-T17390";
const DEPENDENCY = "W1-T17389";
const HEAD = "56dd373219d36e4e2fe69456b95fb253ad3a21b6";
const PR_URL = "https://github.com/craigoley/remudero/pull/22940";
const ISSUE = "https://github.com/craigoley/remudero-ops/issues/5342";
const LINK = "docs/forensics/recovered-task-records.md#recovered-record-4--w1-t16731";

/** #22940's own patch to MASTER-PLAN.md, as GitHub's pulls/{n}/files returns it. */
const PATCH_22940 = [
  "@@ -3245,6 +3245,7 @@ higher-thinking mount than the coding agents; relative, config-validated, flywhe",
  " - P25-RATIFICATION-SCAFFOLD (W1-T15086) — initial plan ratification entry, awaiting operator review.",
  "   It records no approval. Background: P25, the ratification inbox (W1-T110, W1-T111).",
  "   - P25-RATIFICATION-SOURCE: followup:W1-T9267-1795514054103:2026-11-24T10:03:06.744Z:1",
  `+- record-location W1-T16731: see [the recovered task record](${LINK}).`,
  " - record-location W1-T14651 (W1-T15149): no task record for W1-T14651 landed. No `plan/tasks.d/*T14651*` file exists at any ref, and `plan/tasks.yaml` has no such `- id:`.",
  "   - task-record-location-is-explicit: the id is carried only by code and fix-up commits (e.g. PR #20737, `src/lib/queue-judge-gardener.ts`); no alternate-named record was found, and none is invented here.",
  " - record-location W1-T13380 (W1-T14357): the question was raised by the follow-up of run W1-T13380-1795347667660. No task record for W1-T13380 landed: no `plan/tasks.d/*T13380*` file exists at any ref, `plan/tasks.yaml` has no such `- id:`, and `git log --all -S'T13380' -- plan` finds nothing.",
].join("\n");

/** The headings of docs/forensics/recovered-task-records.md on main (#22795). */
const RECOVERED_RECORDS = [
  "# Recovered task records and cited rulings", "",
  "## Recovered record 1 — requirements, cited rulings, and source locator", "", "text", "",
  "## Recovered record 2 — requirements, cited rulings, and source locator", "", "text", "",
  "## Recovered record 3 — requirements, cited rulings, and source locator", "", "text", "",
  "```sh", "# Recovered record 9", "```", "",
  "## Recovered record 4 — W1-T16731", "", "W1-T16731 source locator:", "",
].join("\n");

/** #22940's change view: one modified file and its patch. */
function view22940(): RiskJudgeChangeView {
  return { files: [{ path: "MASTER-PLAN.md", additions: 1, deletions: 0, status: "modified", patch: PATCH_22940 }], truncated: false };
}

/** A checkout whose origin/main holds the recovered-records doc, as the fleet's daemon checkout does. */
function checkoutWithMain(seed: Record<string, string> = {}): string {
  const cloneDir = join(mkdtempSync(join(tmpdir(), "rmd-w1-t17543-")), "checkout");
  originWithClone(cloneDir, { seed: { "MASTER-PLAN.md": "# Master plan\n", "docs/forensics/recovered-task-records.md": RECOVERED_RECORDS, ...seed } });
  return cloneDir;
}

/** The daemon's state/status.json, as its read refresher writes it (entries copied from a live projection). */
function projectionFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t17543-state-"));
  const path = join(dir, "status.json");
  writeFileSync(path, JSON.stringify({
    generated_at: "2026-12-20T15:00:00.000Z",
    note: "Machine-owned projection derived from GitHub. tasks.yaml is never rewritten.",
    tasks: {
      [DEPENDENCY]: { taskId: DEPENDENCY, source: "trailer", status: "merged", merged: true, prUrl: "https://github.com/craigoley/remudero/pull/22795", prNumber: 22795, prState: "MERGED", singlePathCredit: true },
      "W1-T204": { taskId: "W1-T204", status: "queued", merged: false, source: "none", verifyHumanPending: true },
      "W1-T159": { taskId: "W1-T159", source: "head-branch", status: "merged", merged: true, prUrl: "https://github.com/craigoley/remudero/pull/861", prNumber: 861, prState: "MERGED", singlePathCredit: true },
    },
  }, null, 2));
  return path;
}

function input22940(over: Partial<RiskJudgeInput> = {}): RiskJudgeInput {
  return {
    change: { description: `the MASTER-PLAN names where the W1-T16731 record lives — ${PR_URL}`, files: ["MASTER-PLAN.md"], changeView: view22940() },
    gatesState: { review_state: "success", checks_state: "green", owner: "sweep (handed-off head)" },
    planContext: { taskId: TASK, taskType: "implement" },
    ...over,
  };
}

const FIRST_HIGH = { confidence: 0.6, reasons: [
  "the link target docs/forensics/recovered-task-records.md is not shown, so whether it exists cannot be confirmed",
  "the dependency W1-T17389 may not have merged",
] };

function diffEvidence(): RiskJudgeInput["change"]["diff"] {
  return { full: [{ path: "MASTER-PLAN.md", additions: 1, deletions: 0, patch: PATCH_22940 }], summarised: [], budgetChars: 180_000 };
}

test("W1-T17543 the risk judge prompt states whether each linked path and heading exists", async () => {
  const { relativeMarkdownLinksAdded, originMainReader, riskJudgeComputedFacts, githubHeadingSlug } = facts();
  assert.equal(githubHeadingSlug("Recovered record 4 — W1-T16731"), "recovered-record-4--w1-t16731", "GitHub's slug keeps both spaces round the em dash");
  assert.equal(githubHeadingSlug("Use <code>rmd gh</code> <<em>here</em>"), "use-rmd-gh-here", "tags are dropped, nested or not");

  // #22940 itself, against a real checkout's origin/main through the real git reader.
  const checkout = checkoutWithMain();
  const computed = await riskJudgeComputedFacts({ view: view22940(), dependsOn: [], originMain: originMainReader(checkout),
    mergedTasks: async () => assert.fail("no dependency, so the projection is not read") });
  assert.deepEqual(computed.links, [{ from: "MASTER-PLAN.md", target: LINK, path: "docs/forensics/recovered-task-records.md",
    anchor: "recovered-record-4--w1-t16731", pathState: "present", anchorState: "found" }]);
  const mainSha = (await hostWorktreeGitAsync(checkout, ["rev-parse", "origin/main"], { encoding: "latin1" })).trim();
  assert.equal(computed.mainCommit, mainSha.slice(0, 12), "the facts name the origin/main commit they were checked at");
  const description = riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: computed }));
  assert.match(description, /COMPUTED FACTS \(W1-T17543/);
  assert.ok(description.includes(`each path checked at origin/main ${mainSha.slice(0, 12)} and against`), "the prompt names that commit");
  // A reader that cannot name its commit, or fails to, leaves the commit out and the link facts standing.
  const real = originMainReader(checkout);
  for (const commit of [undefined, async () => { throw new Error("rev-parse failed"); }]) {
    const reader = { present: real.present, read: real.read, ...(commit === undefined ? {} : { commit }) };
    const plain = await riskJudgeComputedFacts({ view: view22940(), dependsOn: [], originMain: reader, mergedTasks: async () => assert.fail("unread") });
    assert.equal(plain.mainCommit, undefined);
    assert.equal(plain.links[0]?.pathState, "present");
    assert.ok(riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: plain })).includes("each path checked at origin/main and against"));
  }
  assert.ok(description.includes(`MASTER-PLAN.md links ${LINK} — the path exists at origin/main; the anchor #recovered-record-4--w1-t16731 names a heading in that file`),
    "the description tier states the link's path and heading as checked");
  const diffTier = riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: computed,
    change: { ...input22940().change, diff: diffEvidence(), firstHigh: FIRST_HIGH } }));
  assert.ok(diffTier.includes("the path exists at origin/main; the anchor #recovered-record-4--w1-t16731 names a heading in that file"), "the diff tier states it too");
  assert.match(diffTier, /A reason one of the\nCOMPUTED FACTS below answers is answered by that fact/, "the second look reads a computed fact as an answer");
  assert.doesNotMatch(riskJudge.buildRiskJudgePrompt(input22940()), /COMPUTED FACTS/, "no facts supplied, no section");

  // Every other state, each from a production-shaped patch.
  const patch = (...lines: string[]) => ["@@ -1,1 +1,9 @@", " # Notes", ...lines].join("\n");
  const view: RiskJudgeChangeView = { truncated: false, files: [
    { path: "docs/notes.md", additions: 9, deletions: 0, status: "modified", patch: patch(
      "+see [gone](docs/forensics/missing.md) and [wrong heading](../docs/forensics/recovered-task-records.md#recovered-record-9)",
      "+see [new](new-doc.md#fresh-section), [new, no such heading](new-doc.md#stale), [dropped](old.md) and [moved](moved-from.md)",
      "+an [outside link](../../elsewhere.md), [web](https://example.com/a.md), [mail](mailto:a@b.c), [here](#notes)",
      "+code `[not a link](nope.md)` stays code",
      "+```md", "+[fenced](fenced.md)", "+```",
      "+[ref]: <docs/forensics/recovered-task-records.md>",
    ) },
    { path: "docs/new-doc.md", additions: 3, deletions: 0, status: "added", patch: "@@ -0,0 +1,3 @@\n+# New doc\n+\n+## Fresh section" },
    { path: "docs/old.md", additions: 0, deletions: 2, status: "removed", patch: "@@ -1,2 +0,0 @@\n-# Old\n-" },
    { path: "docs/moved-to.md", additions: 0, deletions: 0, status: "renamed", previousPath: "docs/moved-from.md" },
    { path: "src/lib/handlers.ts", additions: 1, deletions: 0, status: "modified", patch: "@@ -1 +1,2 @@\n+handlers[name](event);" },
  ] };
  assert.deepEqual(relativeMarkdownLinksAdded(view).map((l) => l.target), [
    "docs/forensics/missing.md", "../docs/forensics/recovered-task-records.md#recovered-record-9", "new-doc.md#fresh-section",
    "new-doc.md#stale", "old.md", "moved-from.md", "../../elsewhere.md", "docs/forensics/recovered-task-records.md",
  ], "web, mail, pure-anchor, code and fenced links are not checked, nor a non-markdown file's brackets");
  const states = await riskJudgeComputedFacts({ view, dependsOn: [], originMain: originMainReader(checkout), mergedTasks: async () => assert.fail("unread") });
  const byTarget = new Map(states.links.map((l) => [l.target, l]));
  assert.equal(byTarget.get("docs/forensics/missing.md")?.path, "docs/docs/forensics/missing.md", "resolved against the linking file's folder");
  assert.equal(byTarget.get("docs/forensics/missing.md")?.pathState, "absent");
  assert.deepEqual([byTarget.get("../docs/forensics/recovered-task-records.md#recovered-record-9")?.pathState,
    byTarget.get("../docs/forensics/recovered-task-records.md#recovered-record-9")?.anchorState], ["present", "missing"], "a fenced '#' line is not a heading");
  assert.deepEqual([byTarget.get("new-doc.md#fresh-section")?.pathState, byTarget.get("new-doc.md#fresh-section")?.anchorState], ["added", "found"]);
  assert.equal(byTarget.get("new-doc.md#stale")?.anchorState, "missing");
  assert.equal(byTarget.get("old.md")?.pathState, "deleted");
  assert.equal(byTarget.get("moved-from.md")?.pathState, "deleted", "a rename deletes its old path");
  assert.equal(byTarget.get("../../elsewhere.md")?.pathState, "outside");
  assert.equal(byTarget.get("docs/forensics/recovered-task-records.md")?.pathState, "absent", "a reference definition, resolved to docs/docs/..., is not on main");
  const rendered = riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: states }));
  for (const text of [
    "docs/notes.md links docs/forensics/missing.md — the path does NOT exist at origin/main and this change does not add it",
    "the anchor #recovered-record-9 names NO heading in that file",
    "docs/notes.md links new-doc.md#fresh-section — the path is ADDED by this change; the anchor #fresh-section names a heading in that file",
    "docs/notes.md links old.md — the path is DELETED by this change",
    "docs/notes.md links ../../elsewhere.md — the path resolves outside the repository (not checked)",
  ]) assert.ok(rendered.includes(text), `the prompt states: ${text}`);

  // A heading the change itself adds to, or removes from, a file on main.
  const edited: RiskJudgeChangeView = { truncated: false, files: [
    { path: "README.md", additions: 1, deletions: 0, status: "modified", patch: "@@ -1 +1,2 @@\n+[a](docs/forensics/recovered-task-records.md#recovered-record-5) [b](docs/forensics/recovered-task-records.md#recovered-record-3--requirements-cited-rulings-and-source-locator)" },
    { path: "docs/forensics/recovered-task-records.md", additions: 1, deletions: 1, status: "modified",
      patch: "@@ -77 +77 @@\n-## Recovered record 3 — requirements, cited rulings, and source locator\n+## Recovered record 5" },
  ] };
  const editedFacts = await riskJudgeComputedFacts({ view: edited, dependsOn: [], originMain: originMainReader(checkout), mergedTasks: async () => assert.fail("unread") });
  assert.deepEqual(editedFacts.links.map((l) => l.anchorState), ["added", "removed"]);

  // GitHub's anchors: repeats are suffixed, setext headings and explicit anchors count, a list item's underline does not.
  assert.deepEqual([...facts().githubHeadingAnchors(
    "# Notes\n## Notes\n## Notes\nSetext Title\n============\n- item\n------\n<a id=\"pinned\"></a>\n### `code` and [a link](x.md)\n",
  )], ["notes", "notes-1", "notes-2", "setext-title", "code-and-a-link", "pinned"]);

  // A root-absolute or escaped link, a directory with an anchor, a new file with no patch, an unpatched edit, and a
  // new file whose REST row carries no status.
  const odd: RiskJudgeChangeView = { truncated: false, files: [
    { path: "docs/odd.md", additions: 4, deletions: 0, patch: "@@ -0,0 +1,4 @@\n+# Odd\n+[root](/docs/forensics/recovered-task-records.md#recovered-record-4--w1-t16731) [dir](forensics#x)\n+[big](big.md#top) [kept](../MASTER-PLAN.md#master-plan) [nope](../MASTER-PLAN.md#nope) [bad](%E2%80.md)\n+[spaced](space%20name.md) [self](odd.md#odd)" },
    { path: "docs/big.md", additions: 0, deletions: 0, status: "added" },
    { path: "MASTER-PLAN.md", additions: 3, deletions: 0, status: "modified" },
  ] };
  const oddFacts = await riskJudgeComputedFacts({ view: odd, dependsOn: [], originMain: originMainReader(checkout), mergedTasks: async () => assert.fail("unread") });
  assert.deepEqual(oddFacts.links.map((l) => [l.path, l.pathState, l.anchorState]), [
    ["docs/forensics/recovered-task-records.md", "present", "found"],
    ["docs/forensics", "present", "unreadable"],
    ["docs/big.md", "added", "unreadable"],
    ["MASTER-PLAN.md", "present", "found"],
    ["MASTER-PLAN.md", "present", "missing"],
    ["docs/%E2%80.md", "absent", undefined],
    ["docs/space name.md", "absent", undefined],
    ["docs/odd.md", "added", "found"],
  ]);
  assert.equal(oddFacts.links[1]?.why, "it is not a file at origin/main");
  assert.equal(oddFacts.links[2]?.why, "the change's patch for that file was not supplied");

  // Unreadable is never present: a checkout with no origin/main, and a failed text read.
  const noMain = gitRepo({ kind: "w1-t17543-no-origin" });
  const unread = await riskJudgeComputedFacts({ view: view22940(), dependsOn: [], originMain: originMainReader(noMain.dir), mergedTasks: async () => assert.fail("unread") });
  assert.equal(unread.links[0]?.pathState, "unreadable");
  const unreadPrompt = riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: unread }));
  assert.match(unreadPrompt, /MASTER-PLAN\.md links docs\/forensics\/recovered-task-records\.md#recovered-record-4--w1-t16731 — the path could not be checked \(unreadable: /);
  assert.doesNotMatch(unreadPrompt, /exists at origin\/main/);
  const failingRead = originMainReader(checkout, async (args, input) => {
    if (args[0] === "cat-file" && args[1] === "--batch") throw new Error("git cat-file timed out");
    return hostWorktreeGitAsync(checkout, args, { encoding: "latin1", ...(input === undefined ? {} : { input }) });
  });
  const halfRead = await riskJudgeComputedFacts({ view: view22940(), dependsOn: [], originMain: failingRead, mergedTasks: async () => assert.fail("unread") });
  assert.deepEqual([halfRead.links[0]?.pathState, halfRead.links[0]?.anchorState, halfRead.links[0]?.why], ["present", "unreadable", "git cat-file timed out"]);
  assert.match(riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: halfRead })), /the anchor #recovered-record-4--w1-t16731 could not be checked \(unreadable: git cat-file timed out\)/);
  const garbled = await riskJudgeComputedFacts({ view: view22940(), dependsOn: [], mergedTasks: async () => assert.fail("unread"),
    originMain: originMainReader(checkout, async () => "not a sha\n") });
  assert.match(String(garbled.links[0]?.why), /origin\/main does not resolve to a commit/);
});

test("W1-T17543 the risk judge prompt states each dependency's merge state", async () => {
  const { readMergedTaskProjection, riskJudgeComputedFacts, originMainReader } = facts();
  const statusPath = projectionFile();
  const read = await readMergedTaskProjection(statusPath);
  const computed = await riskJudgeComputedFacts({ view: { files: [], truncated: false }, dependsOn: [DEPENDENCY, "W1-T204", "W1-T159", "W1-T99999", DEPENDENCY],
    originMain: originMainReader("/nonexistent"), mergedTasks: async () => read });
  assert.deepEqual(computed.dependencies, [
    { taskId: DEPENDENCY, state: "merged", source: "trailer", prNumber: 22795 },
    { taskId: "W1-T204", state: "unmerged" },
    { taskId: "W1-T159", state: "merged", source: "head-branch", prNumber: 861 },
    { taskId: "W1-T99999", state: "unreadable", why: "the merged-task projection has no entry for it" },
  ]);
  assert.equal(computed.mergedAsOf, "2026-12-20T15:00:00.000Z");
  const prompt = riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: computed }));
  for (const text of [
    "Remudero-Task trailers and run-<id>-* branches, as of 2026-12-20T15:00:00.000Z, never a shard's status:",
    `    ${DEPENDENCY}: merged (credited by trailer, PR #22795)`,
    "    W1-T204: NOT merged",
    "    W1-T99999: merge state could not be read (unreadable: the merged-task projection has no entry for it)",
  ]) assert.ok(prompt.includes(text), `the prompt states: ${text}`);

  // The shard's own status is never read: only the projection's credit decides.
  const indeterminate = facts().dependencyFacts([DEPENDENCY, "W1-T1"], { kind: "read", tasks: new Map([
    [DEPENDENCY, { taskId: DEPENDENCY, status: "merged", merged: true, indeterminate: true }],
    ["W1-T1", { taskId: "W1-T1", status: "merged" }],
  ]) });
  assert.deepEqual(indeterminate.map((d) => d.state), ["unreadable", "unreadable"], "a status without a merged credit is not a merge");

  // An unreadable projection is stated as unreadable, never as merged.
  for (const bad of [join(tmpdir(), "rmd-w1-t17543-absent", "status.json"), writeTo("{ not json"), writeTo(JSON.stringify({ generated_at: "x" }))]) {
    const unread = await riskJudgeComputedFacts({ view: { files: [], truncated: false }, dependsOn: [DEPENDENCY], originMain: originMainReader("/nonexistent"),
      mergedTasks: () => readMergedTaskProjection(bad) });
    assert.equal(unread.dependencies[0]?.state, "unreadable");
    assert.match(riskJudge.buildRiskJudgePrompt(input22940({ computedFacts: unread })), /W1-T17389: merge state could not be read \(unreadable: the merged-task projection .* (could not be read|has no tasks)/);
  }

  // Wired through runRiskJudge: the judge is shown the facts, and a failed facts read is shown as unreadable.
  const shown: string[] = [];
  const judge = async (judged: RiskJudgeInput): Promise<RiskJudgeVerdict> => {
    shown.push(riskJudge.buildRiskJudgePrompt(judged));
    return { verdict: "low", confidence: 0.95, reasons: ["the dependency merged and the link resolves"] };
  };
  await riskJudge.runRiskJudge(input22940(), { judge, escalate: () => ISSUE, computedFacts: async () => computed });
  assert.ok(shown[0]?.includes(`${DEPENDENCY}: merged (credited by trailer, PR #22795)`));
  await riskJudge.runRiskJudge(input22940(), { judge, escalate: () => ISSUE, computedFacts: async () => { throw new Error("REST files read failed"); } });
  assert.match(String(shown[1]), /COMPUTED FACTS \(W1-T17543\): unreadable \(REST files read failed\)/);

  // Bounded by the mount's own input budget, dependencies first, and the cut named.
  const many = { ...computed, links: Array.from({ length: 40 }, (_, i) => ({ from: "MASTER-PLAN.md", target: `docs/x${i}.md`, path: `docs/x${i}.md`, pathState: "present" as const })) };
  const bounded = riskJudge.boundRiskJudgeComputedFacts(input22940({ computedFacts: many }), () => 600);
  assert.equal(bounded.computedFacts?.dependencies.length, 4, "every dependency fits");
  assert.ok((bounded.computedFacts?.links.length ?? 0) < 40);
  assert.deepEqual(bounded.computedFacts?.cut, { links: `${bounded.computedFacts?.links.length} of 40`, dependencies: "4 of 4" });
  assert.match(riskJudge.buildRiskJudgePrompt(bounded), /Some facts were cut to fit your input budget/);
  assert.deepEqual(riskJudge.boundRiskJudgeComputedFacts(input22940({ computedFacts: many }), () => 0).computedFacts?.cut, { links: "0 of 40", dependencies: "0 of 4" });
  const roomy = input22940({ computedFacts: many });
  assert.equal(riskJudge.boundRiskJudgeComputedFacts(roomy, () => 1e9), roomy, "facts that fit are shown whole");
  await riskJudge.runRiskJudge(input22940(), { judge, escalate: () => ISSUE, computedFacts: async () => many,
    diffSource: { read: async () => view22940(), inputBudgetChars: () => 600 } });
  assert.match(String(shown.at(-1)), /Some facts were cut to fit your input budget/, "runRiskJudge bounds them with the diff source's budget");
});

function writeTo(text: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "rmd-w1-t17543-bad-")), "status.json");
  writeFileSync(path, text);
  return path;
}

// ── the sweep's re-judge of a head escalated under an older judge input ──────────────────────────────────────────

function shard(): Task {
  return { id: TASK, title: "the MASTER-PLAN names where the W1-T16731 record lives", type: "implement", files: ["MASTER-PLAN.md"],
    depends_on: [DEPENDENCY], origin: "operator-session#record-location", design: "add one record-location line to MASTER-PLAN.md" } as unknown as Task;
}

function pr22940(): OpenPrView {
  return { prNumber: 22940, prUrl: PR_URL, taskId: TASK, reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: "2026-12-20T09:00:00Z", headSha: HEAD, autoMergeArmed: false };
}

/** #22940's rows as the live ledger holds them: decided and escalated at this head, the row with no version field. */
function escalatedRows(escalated: Record<string, unknown> = {}): Array<Record<string, unknown>> {
  const digest = riskJudge.riskJudgePlanContextDigest(shard());
  return [
    { ts: "2026-12-20T08:00:00.000Z", task_id: TASK, step: "verdict", verdict: "handed_off", pr_url: PR_URL, reason: "pr_open_yield", head_sha: HEAD },
    { ts: "2026-12-20T08:30:00.000Z", task_id: TASK, step: "review.posted", pr_url: PR_URL, head_sha: HEAD, capped: false, plan_only: false },
    { ts: "2026-12-20T09:10:00.000Z", run_id: "SWEEP-1", task_id: TASK, step: "risk_judge.decision", verdict: "high", confidence: 0.6, action: "escalate",
      reasons: FIRST_HIGH.reasons, evidence_tier: "diff", pr_number: 22940, head_sha: HEAD, plan_context_digest: digest },
    { ts: "2026-12-20T09:10:05.000Z", run_id: "SWEEP-1", task_id: TASK, step: "risk_judge.escalated",
      issue_url: ISSUE, plan_context_digest: digest, pr_number: 22940, head_sha: HEAD, ...escalated },
  ];
}

const LOW = async (): Promise<RiskJudgeVerdict> => ({ verdict: "low", confidence: 0.92, reasons: ["the link resolves and the dependency merged"] });
const HIGH = async (): Promise<RiskJudgeVerdict> => ({ verdict: "high", confidence: 0.9, reasons: ["drifts from the design"] });

function harness(lines: Array<Record<string, unknown>>, verdict = LOW) {
  const armed: string[] = [];
  const judged: string[] = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => {
    lines.push({ ts: "2026-12-20T15:20:00.000Z", run_id: "SWEEP-17543", task_id: TASK, step, ...extra });
  };
  const plan: Plan = { tasks: [shard()], byId: new Map([[TASK, shard()]]) } as unknown as Plan;
  const deps: SweepDeps = {
    arm: (pr) => { armed.push(`${pr.prNumber}@${pr.headSha}`); },
    close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: join(mkdtempSync(join(tmpdir(), "rmd-w1-t17543-sweep-")), "ledger.ndjson"),
    runId: "SWEEP-17543", now: () => Date.parse("2026-12-20T15:20:00Z"), readLedger: () => lines, log,
    handedOffHeadJudgments: sweepModule.handedOffHeadJudgmentPool(),
    planContextDigestFor: riskJudge.riskJudgePlanContextDigestFor(plan),
    judgeHandedOffHead: sweepModule.riskJudgeHandedOffHead((pr) => {
      const task = plan.byId.get(pr.taskId ?? "");
      return {
        input: {
          change: { description: `${task?.title} — ${pr.prUrl}` }, gatesState: {},
          planContext: riskJudge.riskJudgePlanContext(pr.taskId, task),
          planContextDigest: riskJudge.riskJudgePlanContextDigest(task),
        },
        orchestrator: {
          judge: async () => { judged.push(`${pr.prNumber}@${pr.headSha}`); return verdict(); },
          escalate: () => ISSUE, log,
        },
      };
    }),
  };
  return { deps, armed, judged, lines };
}

test("W1-T17543 a head escalated under an older judge input is judged again", async () => {
  const digest = riskJudge.riskJudgePlanContextDigest(shard());
  assert.equal(sweepModule.riskEscalationAwaitingRejudge(pr22940(), escalatedRows(), digest), "judge_input_changed",
    "#22940's escalation predates the version: it is judged once more");
  assert.equal(sweepModule.riskEscalationAwaitingRejudge(pr22940(), escalatedRows({ judge_input_version: riskJudge.RISK_JUDGE_INPUT_VERSION - 1 }), digest),
    "judge_input_changed", "an older version too");
  assert.equal(sweepModule.riskEscalationAwaitingRejudge(pr22940(), escalatedRows(), "f".repeat(64)), "plan_context_changed", "a changed shard keeps its own reason");

  // Through the sweep's existing re-judge path: judged once, and a proceed arms the head.
  const proceeds = harness(escalatedRows());
  await runSweep([pr22940()], proceeds.deps);
  assert.deepEqual(proceeds.judged, [`22940@${HEAD}`]);
  assert.deepEqual(proceeds.armed, [`22940@${HEAD}`], "a proceed on the current input releases the hold");

  // A re-judgment that escalates again writes the current version, and the next pass holds without asking a third time.
  const again = harness(escalatedRows(), HIGH);
  await runSweep([pr22940()], again.deps);
  await runSweep([pr22940()], again.deps);
  assert.deepEqual(again.judged, [`22940@${HEAD}`], "judged once on the current input, then held");
  assert.deepEqual(again.armed, []);
  const rewritten = again.lines.filter((l) => l.step === "risk_judge.escalated").at(-1);
  assert.equal(rewritten?.judge_input_version, riskJudge.RISK_JUDGE_INPUT_VERSION, "the re-judgment's escalated row records the current version");
  assert.equal(rewritten?.plan_context_digest, digest);
});

test("W1-T17543 a head escalated under the current judge input stays held", async () => {
  // The real writer: runRiskJudge escalating a head writes the row the sweep reads back.
  const rows: Array<Record<string, unknown>> = escalatedRows().slice(0, 2);
  const digest = riskJudge.riskJudgePlanContextDigest(shard());
  await riskJudge.runRiskJudge(
    { change: { description: "d" }, gatesState: {}, planContext: riskJudge.riskJudgePlanContext(TASK, shard()), planContextDigest: digest, prNumber: 22940, headSha: HEAD },
    { judge: HIGH, escalate: () => ISSUE, log: (step, extra) => rows.push({ ts: "2026-12-20T15:00:00.000Z", run_id: "SWEEP-1", task_id: TASK, step, ...extra }) },
  );
  const escalated = rows.find((r) => r.step === "risk_judge.escalated");
  assert.deepEqual(Object.keys(escalated ?? {}).sort(),
    ["head_sha", "issue_url", "judge_input_version", "plan_context_digest", "pr_number", "run_id", "step", "task_id", "ts"]);
  assert.equal(sweepModule.riskEscalationAwaitingRejudge(pr22940(), rows, digest), undefined);
  assert.match(String(sweepModule.riskHoldAtHead(rows, pr22940())), /^held by the risk judge since 2026-12-20T15:00:00.000Z in https:\/\/github.com\/craigoley\/remudero-ops\/issues\/5342/);

  const held = harness(rows);
  await runSweep([pr22940()], held.deps);
  await runSweep([pr22940()], held.deps);
  assert.deepEqual(held.judged, [], "an escalation under the current input is never judged again");
  assert.deepEqual(held.armed, [], "and holds the arm exactly as before");
});
