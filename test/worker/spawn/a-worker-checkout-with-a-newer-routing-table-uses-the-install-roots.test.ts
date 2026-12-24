/** W1-T18467: a worker whose checkout holds a routing table newer than the running code routes by the install root's table. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixPromptLessonWorkerArgs } from "#src/cli/commands/fix.js";
import { fixedClock } from "#src/lib/clock.js";
import {
  FIX_PROMPT_LESSON_FILE, FIX_PROMPT_LESSON_FLOOR, FIX_PROMPT_LESSON_GUARDS, FIX_PROMPT_LESSON_SHARE, registerFixPromptLesson, validatePromotionRecord,
  type PromptEvolutionPromotionOutcome,
} from "#src/lib/experiment-promotion.js";
import { mountsPath, resolveClaudeModelAlias } from "#src/lib/mounts.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { resolveWorkerCapabilities, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { captureConsoleError } from "#test/helpers/captured-console.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const COMMITTED = readFileSync(mountsPath(REPO_ROOT), "utf8");

/** The committed table after one edit that must find its line. */
function edited(from: RegExp, to: string, text = COMMITTED): string {
  const next = text.replace(from, to);
  assert.notEqual(next, text, "the positive control: the edit found its line");
  return next;
}
const ledBy = (model: string, text = COMMITTED) => edited(/^( {2}claude_alias_lead:\n(?: {4}.*\n)*? {4}balanced: )\S+/m, `$1${model}`, text);
const withCapabilityRule = (text: string) => edited(/^capabilities:\n/m, "capabilities:\n  invented_rule: { balanced: held }\n", text);
const withTopLevelRule = (text: string) => `${text}\ninvented_section: { a: 1 }\n`;

// Two models the committed table lists for one alias, so the tables differ only in which one leads.
const INSTALLED = "claude-sonnet-5";
const CHECKED_OUT = "claude-sonnet-4-6";

/** A worker's checkout and an install root; a table is written only where one is given. */
function tables(t: TestContext, given: { checkout?: string; install?: string }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18467-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [checkout, install] = [join(root, "checkout"), join(root, "install")];
  for (const [at, text] of [[checkout, given.checkout], [install, given.install]] as const) {
    mkdirSync(at);
    if (text === undefined) continue;
    mkdirSync(dirname(mountsPath(at)), { recursive: true });
    writeFileSync(mountsPath(at), text);
  }
  const captured = captureConsoleError();
  t.after(() => captured.restore());
  return { root, checkout, install, rows: () => captured.lines.filter((line) => line.includes("mounts.newer_than_code"))
    .map((line) => JSON.parse(line) as Record<string, unknown>) };
}
const sonnetIn = (cwd: string, install: string) => resolveClaudeModelAlias("sonnet", resolveWorkerCapabilities(cwd, install));

test("W1-T18467 criterion 1: a checkout table with an unknown rule routes by the install root's table", (t) => {
  for (const [newer, key] of [[withCapabilityRule, "capabilities.invented_rule"], [withTopLevelRule, "invented_section"]] as const) {
    const f = tables(t, { checkout: newer(ledBy(CHECKED_OUT)), install: ledBy(INSTALLED) });
    assert.equal(sonnetIn(f.checkout, f.install), INSTALLED);
    assert.equal(sonnetIn(f.checkout, f.install), INSTALLED);
    assert.deepEqual(f.rows(), [{ event: "mounts.newer_than_code", path: mountsPath(f.checkout), keys: [key], kept: false }],
      "one row names the checkout's table and its unknown rule");
  }
});

test("W1-T18467 criterion 2: invariant:known-keys-checkout-table-wins — a known-keys checkout table still wins", (t) => {
  const f = tables(t, { checkout: ledBy(CHECKED_OUT), install: ledBy(INSTALLED) });
  assert.equal(sonnetIn(f.checkout, f.install), CHECKED_OUT);
  assert.deepEqual(f.rows(), []);
  const unreadable = tables(t, { checkout: "architect: [", install: ledBy(INSTALLED) });
  assert.equal(sonnetIn(unreadable.checkout, unreadable.install), INSTALLED, "a malformed checkout table falls through, as before");
  const absent = tables(t, { install: ledBy(INSTALLED) });
  assert.equal(sonnetIn(absent.checkout, absent.install), INSTALLED, "an absent checkout table falls through, as before");
});

test("W1-T18467 criterion 3: with no install root table the checkout table answers as today", (t) => {
  for (const install of [undefined, "architect: ["]) {
    const f = tables(t, { checkout: withCapabilityRule(ledBy(CHECKED_OUT)), install });
    assert.equal(sonnetIn(f.checkout, f.install), CHECKED_OUT);
  }
  const own = tables(t, { checkout: withCapabilityRule(ledBy(CHECKED_OUT)) });
  assert.equal(sonnetIn(own.checkout, own.checkout), CHECKED_OUT, "a worker in the install root itself reads that one table");
  const none = tables(t, {});
  assert.equal(resolveWorkerCapabilities(none.checkout, none.install), undefined);
});

test("W1-T18467 criterion 4: the fix prompt lesson follows the install root's table when the checkout's has an unknown rule", async (t) => {
  const repo = "acme/remudero";
  const at = Date.UTC(2026, 11, 24, 12);
  /** The prompt a fix round's Claude worker gets, and the model its assignment row names. */
  const launched = async (given: Parameters<typeof tables>[1]) => {
    const f = tables(t, given);
    // Registered as the gardener registers one, because the reader checks each lesson's hash.
    const lesson = (model: string) => {
      const [createdAt, expiresAt] = [fixedClock(at - 1_000).iso(), fixedClock(at + 86_400_000).iso()];
      const promotion = validatePromotionRecord({ version: "experiment-promotion-v1", promotionId: `lesson-${model}`, candidate: "lesson", baseline: "base",
        scope: { repo, policyScope: "fix-prompt", model }, comparisonPopulation: "settled rounds", denominatorFloor: FIX_PROMPT_LESSON_FLOOR,
        observationWindow: { start: createdAt, end: expiresAt }, guardMetrics: FIX_PROMPT_LESSON_GUARDS, maxExposure: FIX_PROMPT_LESSON_SHARE,
        owner: "test", createdAt, expiresAt, rollback: { plan: "remove it", reason: "it regressed" }, state: "proposed" });
      const scored = (candidateId: string, passed: number) => ({ candidateId, overall: { scored: 10, passed, passRate: passed / 10 } });
      const registered = registerFixPromptLesson({ candidates: [], winner: undefined, promotion,
        scores: [scored("base", 0), scored("lesson", 10)] } as unknown as PromptEvolutionPromotionOutcome, `lesson for ${model}`);
      assert.ok(registered);
      return { ...registered, promotion: { ...registered.promotion, state: "promoted" } };
    };
    writeFileSync(join(f.root, FIX_PROMPT_LESSON_FILE), JSON.stringify({ lastScoredAt: null, lessons: [lesson(INSTALLED), lesson(CHECKED_OUT)] }));
    const rows: Array<Record<string, unknown>> = [];
    const args: SpawnWorkerArgs = { taskId: "W1-T1", cwd: f.checkout, prompt: "fix it", model: "sonnet", settingsFile: "",
      permissionMode: "bypassPermissions", providerRouting: { readClaudeHealth: async () => ({ degradedModels: [], source: "fresh" }) } };
    const routed = fixPromptLessonWorkerArgs(args, { stateDir: f.root, repo, roundId: "round-1", clock: fixedClock(at),
      log: (step, fields) => rows.push({ step, ...fields }), installRoot: f.install });
    const health = routed.providerRouting!.readClaudeHealth!;
    return { health, prompt: () => routed.promptFor!({ provider: "claude" } as Parameters<NonNullable<SpawnWorkerArgs["promptFor"]>>[0]), rows };
  };
  const newer = await launched({ checkout: withCapabilityRule(ledBy(CHECKED_OUT)), install: ledBy(INSTALLED) });
  await newer.health();
  assert.match(newer.prompt(), new RegExp(`lesson for ${INSTALLED}`));
  assert.deepEqual(newer.rows.map((row) => row.model), [INSTALLED]);

  const known = await launched({ checkout: ledBy(CHECKED_OUT), install: ledBy(INSTALLED) });
  await known.health();
  assert.deepEqual([known.prompt().includes(`lesson for ${CHECKED_OUT}`), known.rows.map((row) => row.model)], [true, [CHECKED_OUT]]);

  const none = await launched({});
  await assert.rejects(none.health(), /could not read the routing table/);
  assert.equal(none.prompt(), "fix it", "no table names a model, so no lesson is attached");
});
