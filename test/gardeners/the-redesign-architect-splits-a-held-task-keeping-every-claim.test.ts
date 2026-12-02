import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runGardenAsync, type GardenerDeps } from "#src/lib/gardener.js";
import { machineSplitChildJudge, renderFilingRulingBlock } from "#src/lib/machine-filing-judge.js";
import { withMovedFromLine } from "#src/lib/plan-task-move.js";
import { DEFAULT_RISK_POLICY } from "#src/lib/risk-judge.js";
import { lintTask, machineAuthorVerifyViolation, taskRulingPin } from "#src/lib/task-linter.js";
import { landingIdentity } from "#src/lib/feedback-landing.js";
import { productionPlanGardenOps, soleTaskId, type PlanOpsRead } from "#src/lib/plan-gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { applyRedesignSplit, buildRedesignSources, redesignGardenSpec, redesignSplitRefusal, type RedesignSources, type RedesignSplit } from "#src/lib/redesign-gardener.js";
import { parseWhitelistedProof } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const OPS_ID = "W1-T101";
const OPS_SHARD = "plan/tasks.d/W1-T101-three-parts.yaml";
const PIN = "a".repeat(40);
const BRANCH = "rmd/task-files-ops";
const clock = fixedClock(Date.parse("2026-11-30T12:00:00Z"));
const answer = (value: object) => `REDESIGN: ${JSON.stringify(value)}`;

/** Three criteria, one a guard with a wrapped claim, so the copy must keep every byte of each item. */
function record(id = OPS_ID): string {
  return [
    `- id: ${id}`, "  title: build three parts", "  repo: remudero", "  type: implement",
    "  verify: human", "  risk: high # span", "  band_meaning: span", "  depends_on: [W1-T50]", "  priority: 2",
    "  origin: \"operator-session#example\"",
    `  # refusal-amendment (${id}, run run-example, 2026-11-30T08:00:00.000Z): the worker refused criterion 2`,
    `  #   worker evidence: ${id} is three concerns.`,
    "  files:", "    - src/a.ts", "    - src/b.ts", "    - src/c.ts",
    "  status: queued", "  attempts: 3",
    "  acceptance:",
    "    - claim: \"part a works\"", "      proof: \"grep: export const a in src/a.ts\"",
    "    - claim: >-", "        part b works,", "        across two lines", "      proof: \"grep: export const b in src/b.ts\"",
    "    - claim: \"part c holds\"", "      kind: guard", "      proof: \"grep: export const c in src/c.ts\"",
    "  design: |", "    One design paragraph the children keep.", "",
  ].join("\n");
}

const LEGACY_DECLARATION = `NO-INVARIANTS: ${OPS_ID} was filed before declared invariants (W1-T11746) and declares none; this split only moves its criteria.`;

/** The same record with criterion 3 mapping a declared design invariant. */
function invariantRecord(): string {
  return record().replace("\"part c holds\"", "\"invariant:c-holds — part c holds\"")
    .replace("  design: |", "  design: |\n    INVARIANT c-holds: the c behavior remains intact");
}

const goodSplit: RedesignSplit = { reason: "three separable parts", children: [
  { criteria: [1, 3], files: ["src/a.ts", "src/c.ts"], amendment: "Build a and c." },
  { criteria: [2], files: ["src/b.ts"], amendment: "Build b." },
] };

function opsRead(text = record()): Extract<PlanOpsRead, { outcome: "ok" }> {
  return { outcome: "ok", pin: PIN, tasks: parseTasksFromYaml(text, OPS_SHARD), shards: new Map([[OPS_ID, OPS_SHARD]]), sources: new Map([[OPS_SHARD, text]]) };
}

function fixture(t: TestContext, response: string, mint?: (branch: string) => string, text = record()) {
  const { dir: root } = gitRepo({ scope: t, kind: "redesign-split" });
  for (const dir of ["plan/tasks.d", "src", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  for (const f of ["a", "b", "c"]) writeFileSync(join(root, `src/${f}.ts`), `export const ${f} = 1;\n`);
  const rows: Array<Record<string, unknown>> = [];
  const deps: GardenerDeps = {
    repoRoot: root, stateDir: join(root, "state"), clock, seed: 1,
    log: (step, data) => { rows.push({ ...data, step, ts: clock.iso() }); },
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({ root, land: () => "https://example.test/pull/100", dispose: () => {} }),
  };
  const overrides: Partial<RedesignSources> = {
    judgeText: async () => response,
    ledger: (steps, since) => rows.filter((r) => steps.includes(String(r.step)) && String(r.ts) >= since),
    ...(mint ? { mintTaskId: mint } : {}),
  };
  const landed: Array<{ relPath: string; content: string; proof: string; newFile?: true }> = [];
  const seam = { read: async () => opsRead(text), land: (inputs: readonly { relPath: string; content: string; proof: string; newFile?: true }[]) => { landed.push(...inputs); },
    landingBranch: () => BRANCH };
  return { root, deps, overrides, rows, landed, seam };
}

test("W1-T15406 criterion 1: a split answer lands the withdrawn parent and children whose criteria together are the parent's verbatim", async (t) => {
  const branches: string[] = [];
  let next = 15500;
  const w = fixture(t, answer({ verdict: "split", ...goodSplit }));
  w.overrides.prepareSplitMinter = async () => {
    await Promise.resolve();
    return (branch) => { branches.push(branch); return `W1-T${next++}`; };
  };
  await runGardenAsync(redesignGardenSpec(w.deps, w.overrides, w.seam), w.deps);
  assert.deepEqual(branches, [BRANCH, BRANCH], "each child id is reserved against the ops landing's branch");
  assert.deepEqual(w.landed.map((i) => i.relPath), [OPS_SHARD, "plan/tasks.d/W1-T15500-split-of-w1-t101.yaml", "plan/tasks.d/W1-T15501-split-of-w1-t101.yaml"]);
  assert.deepEqual(w.landed.map((i) => i.newFile === true), [false, true, true]);
  const [parent] = parseTasksFromYaml(w.landed[0]!.content, OPS_SHARD);
  assert.equal(parent!.status, "blocked");
  assert.equal(parent!.retirement, "withdrawn");
  assert.match(w.landed[0]!.content, /split into W1-T15500, W1-T15501/);
  const original = parseTasksFromYaml(record(), OPS_SHARD)[0]!;
  const children = w.landed.slice(1).map((i) => parseTasksFromYaml(i.content, i.relPath)[0]!);
  assert.deepEqual([children[0]!.acceptance![0], children[1]!.acceptance![0], children[0]!.acceptance![1]], original.acceptance);
  for (const c of children) {
    assert.equal(c.status, "queued");
    assert.equal(c.attempts, 0);
    assert.equal(c.risk, original.risk);
    assert.equal(c.verify, "human", "a non-default verify is carried, not reset");
    assert.equal(c.verify, original.verify);
    assert.equal(c.priority, original.priority);
    assert.deepEqual(c.depends_on, ["W1-T50"]);
    assert.deepEqual(c.depends_on, original.depends_on);
    assert.equal(c.design, `${original.design!.trimEnd()}\n${LEGACY_DECLARATION}\n`, "the parent's design plus only the declaration the lint asks for");
    assert.deepEqual(lintTask(c, { requireDesignInvariantDeclaration: true }).violations.filter((v) => v.check === "design-invariant-proof"), []);
    assert.ok(c.files!.every((f) => original.files!.includes(f)));
    assert.match(c.amendment!, /split of W1-T101/);
  }
  assert.deepEqual(children.map((c) => c.files), [["src/a.ts", "src/c.ts"], ["src/b.ts"]]);
  assert.ok(!/refusal-amendment/.test(w.landed[1]!.content), "the parent's pointers stay with the parent");
  for (const input of w.landed) assert.equal(parseWhitelistedProof(input.proof)?.kind, "grep");
  assert.ok(!w.rows.some((r) => r.step === "redesign.judged" && r.outcome === "refused"));

  // Review finding at eabf815: a design filed before W1-T11746 declares neither form, so every child failed the
  // changed-task lint and the atomic landing refused the whole split. A design that already declares is carried as is,
  // and a record with no design at all gains one holding only the declaration.
  const declared = record().replace("    One design paragraph the children keep.", "    One design paragraph the children keep.\n    NO-INVARIANTS: parts a, b and c keep no prior behavior.");
  const noDesign = record().replace(/  design: \|\n.*\n/, "");
  assert.equal(parseTasksFromYaml(noDesign, OPS_SHARD)[0]!.design, undefined);
  for (const [source, expected] of [[declared, parseTasksFromYaml(declared, OPS_SHARD)[0]!.design], [noDesign, `${LEGACY_DECLARATION}\n`]] as const) {
    const draft = applyRedesignSplit(source, OPS_SHARD, goodSplit, "0123456789abcdef", ["W1-T15500", "W1-T15501"], "2026-11-30");
    assert.ok(!("refused" in draft), JSON.stringify(draft));
    for (const child of draft.children) {
      const parsed = parseTasksFromYaml(child.text, child.rel)[0]!;
      assert.equal(parsed.design, expected);
      assert.deepEqual(lintTask(parsed, { requireDesignInvariantDeclaration: true }).violations.filter((v) => v.check === "design-invariant-proof"), []);
    }
  }
  // The inventory lints a non-machine child as the changed-task pass does, so an undeclared child is refused before
  // any id is reserved instead of at the atomic landing.
  const undeclaredChild = fixture(t, answer({ verdict: "split", ...goodSplit }));
  const sources = buildRedesignSources(undeclaredChild.deps, {});
  const childText = record("W1-T15530");
  assert.match(String(sources.landingRefusal("plan/tasks.d/W1-T15530-child.yaml", childText, "", undefined)), /design-invariant-proof/);
  assert.equal(sources.landingRefusal("plan/tasks.d/W1-T15530-child.yaml", declared.replace(OPS_ID, "W1-T15530"), "", undefined), undefined);

  // REPRODUCTION REQUIRED — reviewer-unmet finding: the changed-task lint sees each child
  // as a new record. Copying a task-wide invariant declaration to both children while assigning
  // its one acceptance claim to only one child makes the other child's design-invalid by itself.
  const invariantText = invariantRecord();
  const unsafe = applyRedesignSplit(invariantText, OPS_SHARD, goodSplit, "0123456789abcdef",
    ["W1-T15510", "W1-T15511"], "2026-11-30");
  assert.ok(!("refused" in unsafe), "the reproducer drafts the children the production lint would inspect");
  const unsafeChildren = unsafe.children.map((child) => parseTasksFromYaml(child.text, child.rel)[0]!);
  const childLint = lintTask(unsafeChildren[1]!, { requireDesignInvariantDeclaration: true });
  assert.ok(childLint.violations.some((violation) => violation.check === "design-invariant-proof"
    && /invariant \"c-holds\" has no acceptance claim/.test(violation.message)),
  "the child's copied design reproduces the production changed-task lint block");

  // Drive the producer named by review: Architect response -> redesign inventory -> split landing.
  // The refusal must happen before the ops id minter or atomic landing can accept the invalid group.
  let invariantReservations = 0;
  const guarded = fixture(t, answer({ verdict: "split", ...goodSplit }), undefined, invariantText);
  guarded.overrides.prepareSplitMinter = async () => (branch) => {
    assert.equal(branch, BRANCH);
    invariantReservations++;
    return `W1-T${15520 + invariantReservations}`;
  };
  await runGardenAsync(redesignGardenSpec(guarded.deps, guarded.overrides, guarded.seam), guarded.deps);
  assert.deepEqual(guarded.landed, [], "the atomic landing must not receive a child that changed-task lint rejects");
  assert.equal(invariantReservations, 0, "the inventory refuses the incompatible partition before reserving ids");
  assert.ok(guarded.rows.some((row) => row.step === "redesign.judged" && row.outcome === "refused"
    && /design invariant c-holds cannot be split/.test(String(row.reason))));
});

test("W1-T15406 criterion 2: a split is refused when a claim is dropped or duplicated, a file is added, a child is alone, the record is public or no id can be reserved", async (t) => {
  const task = parseTasksFromYaml(record(), OPS_SHARD)[0]!;
  const refuse = (split: RedesignSplit, ops = true) => redesignSplitRefusal(task, split, ops);
  assert.match(refuse({ ...goodSplit, children: [goodSplit.children[0]!, { ...goodSplit.children[1]!, criteria: [] }] }) ?? "", /carries no criterion/);
  assert.match(refuse({ ...goodSplit, children: [{ ...goodSplit.children[0]!, criteria: [1] }, goodSplit.children[1]!] }) ?? "", /criterion 3 is in no child/);
  assert.match(refuse({ ...goodSplit, children: [goodSplit.children[0]!, { ...goodSplit.children[1]!, criteria: [2, 3] }] }) ?? "", /criterion 3 is in child 1 and child 2/);
  assert.match(refuse({ ...goodSplit, children: [goodSplit.children[0]!, { ...goodSplit.children[1]!, files: ["src/b.ts", "src/new.ts"] }] }) ?? "", /declares src\/new\.ts/);
  assert.match(refuse({ ...goodSplit, children: [{ criteria: [1, 2, 3], files: ["src/a.ts"], amendment: "all" }] }) ?? "", /two or more children/);
  assert.match(refuse({ ...goodSplit, children: [goodSplit.children[0]!, { ...goodSplit.children[1]!, criteria: [4] }] }) ?? "", /criterion 4, which the task does not have/);
  assert.match(refuse(goodSplit, false) ?? "", /only an ops record splits/);
  assert.equal(refuse(goodSplit), undefined);
  const invariantText = invariantRecord();
  const invariantTask = parseTasksFromYaml(invariantText, OPS_SHARD)[0]!;
  assert.match(redesignSplitRefusal(invariantTask, goodSplit, true) ?? "", /design invariant c-holds cannot be split across children/);
  // Through the pass: no minter refuses and lands nothing; a public record is refused at judgement.
  let invariantReservations = 0;
  const incompatible = fixture(t, answer({ verdict: "split", ...goodSplit }), undefined, invariantText);
  incompatible.overrides.prepareSplitMinter = async () => (branch) => { invariantReservations++; return `W1-T${branch.length}`; };
  await runGardenAsync(redesignGardenSpec(incompatible.deps, incompatible.overrides, incompatible.seam), incompatible.deps);
  assert.deepEqual(incompatible.landed, []);
  assert.equal(invariantReservations, 0, "an invariant-incompatible split is rejected before reserving child ids");
  assert.ok(incompatible.rows.some((r) => r.step === "redesign.judged" && r.outcome === "refused" && /design invariant c-holds/.test(String(r.reason))));
  const malformed = fixture(t, answer({ verdict: "split", reason: "bad children", children: null }));
  await runGardenAsync(redesignGardenSpec(malformed.deps, malformed.overrides, malformed.seam), malformed.deps);
  assert.deepEqual(malformed.landed, []);
  assert.ok(malformed.rows.some((r) => r.step === "redesign.judged" && r.outcome === "unparseable" && /needs a children array/.test(String(r.reason))));
  const empty = fixture(t, answer({ verdict: "split", reason: "empty split", children: [] }));
  await runGardenAsync(redesignGardenSpec(empty.deps, empty.overrides, empty.seam), empty.deps);
  assert.deepEqual(empty.landed, []);
  assert.ok(empty.rows.some((r) => r.step === "redesign.judged" && r.outcome === "refused" && r.reason === "a split needs two or more children"));
  const w = fixture(t, answer({ verdict: "split", ...goodSplit }));
  await runGardenAsync(redesignGardenSpec(w.deps, w.overrides, w.seam), w.deps);
  assert.deepEqual(w.landed, []);
  assert.ok(w.rows.some((r) => r.step === "redesign.judged" && r.outcome === "refused" && r.reason === "no task-id minter for the ops landing" && r.retryable === true));
  // A minter that cannot reserve refuses retryably and lands nothing.
  const failing = fixture(t, answer({ verdict: "split", ...goodSplit }), () => { throw new Error("reservation contested"); });
  await runGardenAsync(redesignGardenSpec(failing.deps, failing.overrides, failing.seam), failing.deps);
  assert.deepEqual(failing.landed, []);
  assert.ok(failing.rows.some((r) => r.step === "redesign.judged" && r.outcome === "refused"
    && r.reason === "a child id could not be reserved: reservation contested" && r.retryable === true));
});

test("W1-T15406 criterion 2: the production ops seam names the ops landing's branch only when a plan destination is named", (t) => {
  const { dir: root } = gitRepo({ scope: t, kind: "redesign-split-branch" });
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const seam = () => productionPlanGardenOps({ repoRoot: root, stateDir, stateRoot: root, log: () => {} });
  assert.equal(seam().landingBranch?.(), undefined, "no destination, no branch to reserve against");
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["task"] }));
  assert.equal(seam().landingBranch?.(), landingIdentity({ family: "task-files", targetRepository: { owner: "acme", repo: "ops" } }).branch);
});

test("W1-T15406 criterion 3: invariant:split-keeps-every-claim — every partition's children carry the parent's acceptance items byte for byte", () => {
  const partitions: number[][][] = [[[1], [2], [3]], [[1, 2], [3]], [[2], [1, 3]], [[3], [1, 2]], [[2, 3], [1]]];
  for (const eol of ["\n", "\r\n"]) {
    const header = `# reservation: retained by the plan mover${eol}${eol}`;
    const migrated = withMovedFromLine(header + record().replaceAll("\n", eol), OPS_ID, PIN);
    assert.equal(soleTaskId(migrated), OPS_ID);
    const layout = migrated.replace("    - claim: >-", `    # The next claim wraps.${eol}    - claim: >-`);
    const acceptanceHeader = `  acceptance:${eol}`;
    const items = layout.slice(layout.indexOf(acceptanceHeader) + acceptanceHeader.length, layout.indexOf("  design: |"));
    const commented = layout.replace(acceptanceHeader, `  acceptance: # criteria follow${eol}${eol}    # Applies to the original task.${eol}`);
    const aligned = commented.replace(/^    - /gm, "  - ").replace(/^      /gm, "    ");
    for (const [source, markerIndent] of [[commented, 4], [aligned, 2]] as const) {
      const raw = items.split(/(?=^ {4}- )/m).map((item) => item.replace(/^    # The next claim wraps\.\r?\n/m, ""));
      const sourceItems = markerIndent === 4 ? raw : raw.map((item) => item.replace(/^    - /gm, "  - ").replace(/^      /gm, "    "));
      for (const parts of partitions) {
        const split: RedesignSplit = { reason: "r", children: parts.map((criteria) => ({ criteria, files: ["src/a.ts"], amendment: "x" })) };
        const ids = parts.map((_, i) => `W1-T${900 + i}`);
        const draft = applyRedesignSplit(source, OPS_SHARD, split, "0123456789abcdef", ids, "2026-11-30");
        assert.ok(!("refused" in draft), JSON.stringify(draft));
        assert.ok(draft.parent.startsWith(header));
        assert.equal(parseTasksFromYaml(draft.parent, OPS_SHARD)[0]!.moved_from, `remudero@${PIN}`);
        assert.ok(draft.children.every((child) => parseTasksFromYaml(child.text, child.rel)[0]!.moved_from === undefined));
        const carried = draft.children.map((c) => c.text.slice(c.text.indexOf("  acceptance:\n") + "  acceptance:\n".length, c.text.indexOf("  amendment: |")));
        const byIndex = new Map<number, string>();
        parts.forEach((criteria, i) => {
          const pieces = carried[i]!.split(/(?=^ {2,4}- claim:)/m);
          [...criteria].sort().forEach((n, k) => byIndex.set(n, pieces[k]!));
        });
        assert.deepEqual([1, 2, 3].map((n) => byIndex.get(n)), sourceItems, `${JSON.stringify(parts)} keeps every item's bytes at indent ${markerIndent}`);
      }
    }
  }

  // Review finding at eabf815: a merged GitHub edit can put an item's `-` on its own line with its map below it. The
  // production mover keeps that layout, and the copy must start at the dash, not at the map, or the child's acceptance
  // parses as a map and the split is refused.
  const dashSource = record().replace(/^    - claim:/gm, "    -\n      claim:");
  const dashItems = dashSource.slice(dashSource.indexOf("  acceptance:\n") + "  acceptance:\n".length, dashSource.indexOf("  design: |"))
    .split(/(?=^ {4}-$)/m);
  assert.equal(dashItems.length, 3);
  assert.deepEqual(parseTasksFromYaml(dashSource, OPS_SHARD)[0]!.acceptance, parseTasksFromYaml(record(), OPS_SHARD)[0]!.acceptance);
  for (const parts of partitions) {
    const split: RedesignSplit = { reason: "r", children: parts.map((criteria) => ({ criteria, files: ["src/a.ts"], amendment: "x" })) };
    const draft = applyRedesignSplit(dashSource, OPS_SHARD, split, "0123456789abcdef", parts.map((_, i) => `W1-T${970 + i}`), "2026-11-30");
    assert.ok(!("refused" in draft), JSON.stringify(draft));
    const byIndex = new Map<number, string>();
    parts.forEach((criteria, i) => {
      const c = draft.children[i]!.text;
      const pieces = c.slice(c.indexOf("  acceptance:\n") + "  acceptance:\n".length, c.indexOf("  amendment: |")).split(/(?=^ {4}-$)/m);
      [...criteria].sort().forEach((n, k) => byIndex.set(n, pieces[k]!));
    });
    assert.deepEqual([1, 2, 3].map((n) => byIndex.get(n)), dashItems, `${JSON.stringify(parts)} keeps each dash-on-its-own-line item's bytes`);
  }

  // Public task shards may be edited into valid flow-style YAML. Preserve each flow item's
  // spelling and any comment attached to that item while expanding the selected items into a
  // block sequence in each child.
  const flowItems = [
    '{claim: "part a works", proof: "grep: export const a in src/a.ts"}',
    '{claim: "part b works, across two lines", proof: "grep: export const b in src/b.ts"}',
    '{claim: "invariant:c-holds — part c holds", kind: guard, proof: "grep: export const c in src/c.ts"} # retained with c',
  ];
  const flowSource = record().replace(
    /  acceptance:\n(?:    - .*\n(?:      .*\n)*)+?(?=  design: \|)/,
    `  acceptance: [${flowItems[0]}, ${flowItems[1]}, ${flowItems[2]}\n  ]\n`,
  );
  const flowTask = parseTasksFromYaml(flowSource, OPS_SHARD)[0]!;
  assert.equal(flowTask.acceptance?.length, flowItems.length);
  for (const parts of partitions) {
    const split: RedesignSplit = { reason: "r", children: parts.map((criteria) => ({ criteria, files: ["src/a.ts"], amendment: "x" })) };
    const ids = parts.map((_, i) => `W1-T${950 + i}`);
    const draft = applyRedesignSplit(flowSource, OPS_SHARD, split, "0123456789abcdef", ids, "2026-11-30");
    assert.ok(!("refused" in draft), JSON.stringify(draft));
    const byIndex = new Map<number, string>();
    parts.forEach((criteria, i) => {
      const child = draft.children[i]!;
      const parsed = parseTasksFromYaml(child.text, child.rel)[0]!;
      assert.deepEqual(parsed.acceptance, criteria.map((n) => flowTask.acceptance![n - 1]));
      for (const n of criteria) {
        byIndex.set(n, flowItems[n - 1]!);
        assert.ok(child.text.includes(`    - ${flowItems[n - 1]}`), `criterion ${n} keeps its original flow item bytes`);
      }
    });
    assert.match(draft.children.map((child) => child.text).join("\n"), /# retained with c/);
    assert.deepEqual([1, 2, 3].map((n) => byIndex.get(n)), flowItems);
  }
});

test("W1-T15406 criterion 1: a machine split keeps verify auto with a fresh exact ruling for each child", async (t) => {
  const original = record().replace("verify: human", "verify: auto\n  author_class: machine");
  const parent = parseTasksFromYaml(original, OPS_SHARD)[0]!;
  const ruledParent = original + renderFilingRulingBlock(parent, { verdict: "low", action: "proceed", confidence: 1, reasons: ["parent only"], judgedAt: clock.iso() });
  const text = withMovedFromLine(ruledParent.replaceAll("\n", "\r\n"), OPS_ID, PIN);
  const expected = ["W1-T15500", "W1-T15501"];
  for (const variant of ["proceed", "escalate", "unavailable", "missing", "contract changed", "throws"] as const) {
    const ruled: string[] = [];
    const released: string[] = [];
    let next = 15500;
    const mint = Object.assign(() => `W1-T${next++}`, { releaseAsync: async (id: string) => { released.push(id); } });
    const f = fixture(t, answer({ verdict: "split", ...goodSplit }), mint, text);
    writeFileSync(join(f.root, "plan/tasks.yaml"), [
      "- id: W1-T50", "  title: prerequisite already done", "  repo: remudero", "  type: implement", "  status: done", "",
    ].join("\n"));
    if (variant !== "missing") {
      f.overrides.judgeSplitChild = async (child, catalog) => {
        assert.equal(child.verify, "auto");
        assert.equal(child.risk_ruling, undefined);
        assert.ok(catalog.byId.has("W1-T50"));
        if (variant === "throws") throw new Error("policy is unreadable");
        if (variant === "unavailable" && child.id === expected[1]) return { kind: "unavailable", task: child, reason: "judge unavailable" };
        const judgedTask = variant === "contract changed" && child.id === expected[1] ? { ...child, title: "changed" } : child;
        return machineSplitChildJudge({
          clock, riskPolicy: () => DEFAULT_RISK_POLICY, codeRoot: f.root, log: f.deps.log,
          riskJudge: async (input) => {
            ruled.push(input.planContext.taskId!);
            await Promise.resolve();
            return { verdict: variant === "escalate" && child.id === expected[1] ? "high" : "low",
              confidence: 1, reasons: ["fresh child judgement"] };
          },
        })(judgedTask, catalog);
      };
    }
    await runGardenAsync(redesignGardenSpec(f.deps, f.overrides, f.seam), f.deps);
    if (variant !== "proceed") {
      assert.deepEqual(f.landed, [], variant);
      assert.deepEqual(released, expected, variant);
      const reason = { escalate: /did not clear/, unavailable: /judge unavailable/, missing: /no risk judge/,
        "contract changed": /changed before its ruling/, throws: /policy is unreadable/ }[variant];
      assert.ok(f.rows.some((r) => r.step === "redesign.judged" && r.outcome === "refused" && reason.test(String(r.reason))), variant);
      continue;
    }
    assert.deepEqual(ruled, expected);
    assert.deepEqual(released, []);
    assert.equal(f.landed.length, 3);
    const children = f.landed.slice(1).map((input) => parseTasksFromYaml(input.content, input.relPath)[0]!);
    for (const child of children) {
      assert.equal(child.verify, parent.verify);
      assert.equal(child.author_class, "machine");
      assert.equal(machineAuthorVerifyViolation(child), undefined);
      assert.equal(child.risk_ruling?.pin, taskRulingPin(child));
      assert.notEqual(child.risk_ruling?.pin, taskRulingPin(parent));
      assert.deepEqual(child.risk_ruling?.reasons, ["fresh child judgement"]);
      assert.deepEqual(child.depends_on, parent.depends_on);
    }
  }
});
