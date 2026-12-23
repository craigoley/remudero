/** A release ahead of `claude_alias_lead` is served only by its exact id; the aliases move when the lead's line moves. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { batchPriceFor } from "#src/lib/judge-replay-batch.js";
import { resolveClaudeModelHealth, type ClaudeModelHealthReading } from "#src/lib/claude-model-health.js";
import { claudeCandidatesFrom, loadMounts, MountsError, mountsPath, resolveClaudeModelAlias, type CapabilityLadder } from "#src/lib/mounts.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { gitWorkTreeAncestor } from "#src/lib/worker-home.js";
import { withClaudeLead } from "#test/helpers/claude-ladder.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-21T21:00:00.000Z");
const PAIRS = [
  { alias: "sonnet", capability: "balanced", release: "claude-sonnet-5-6", previous: "claude-sonnet-5-5" },
  { alias: "opus", capability: "frontier", release: "claude-opus-5-6", previous: "claude-opus-5-5" },
];
/** The committed table with each release on trial ahead of its lead, whichever model leads the committed one. */
const TABLE_TEXT = PAIRS.reduce((text, { capability, release, previous }) => withClaudeLead(text, capability, previous, [release]),
  readFileSync(mountsPath(REPO_ROOT), "utf8"));
const TABLE = parsedTable(TABLE_TEXT);
const reading = (degradedModels: string[], source: ClaudeModelHealthReading["source"] = "fresh"): ClaudeModelHealthReading =>
  ({ degradedModels, source, observedAtMs: NOW });

function tableWith(edit: (text: string) => string): CapabilityLadder {
  const text = edit(TABLE_TEXT);
  assert.notEqual(text, TABLE_TEXT, "the positive control: the edit found its line");
  return parsedTable(text);
}
function parsedTable(text: string): CapabilityLadder {
  const dir = mkdtempSync(join(tmpdir(), "rmd-alias-lead-"));
  try {
    writeFileSync(join(dir, "mounts.yaml"), text);
    return loadMounts(join(dir, "mounts.yaml")).capabilities as CapabilityLadder;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const withLead = (capability: string, model: string) => tableWith((text) =>
  text.replace(new RegExp(`(claude_alias_lead:\\n(?:    .*\\n)*?    ${capability}: )\\S+`), `$1${model}`));

test("Opus 5.6 and Sonnet 5.6 are served by exact id and fall back to their 5.5 model", () => {
  for (const { capability, release, previous } of PAIRS) {
    assert.equal(TABLE.claude[release], capability);
    assert.equal(resolveClaudeModelHealth(release, TABLE, reading([])).routedModel, release);
    assert.equal(resolveClaudeModelHealth(release, TABLE, reading([], "unknown")).routedModel, release);
    const incident = resolveClaudeModelHealth(release, TABLE, reading([release]));
    assert.equal(incident.routedModel, previous, "an incident on the release moves its request to the previous model");
    assert.equal(incident.state, "degraded");
    assert.equal(resolveClaudeModelHealth(previous, TABLE, reading([])).routedModel, previous, "the previous model never moves up");
  }
});

test("an alias starts at its lead, so an incident on the lead never moves it up to a release on trial", () => {
  for (const { alias, capability, release, previous } of PAIRS) {
    const held = withLead(capability, release);
    assert.equal(resolveClaudeModelAlias(alias, held), release, "promotion is the lead's one line");
    assert.equal(resolveClaudeModelAlias(alias, TABLE), previous);
    assert.equal(resolveClaudeModelHealth(alias, TABLE, reading([])).routedModel, previous);
    const incident = resolveClaudeModelHealth(alias, TABLE, reading([previous])).routedModel;
    assert.equal(incident, claudeCandidatesFrom(previous, TABLE)[1]);
    assert.notEqual(incident, release);
  }
});

test("a table that names no alias lead starts its aliases at the first candidate", () => {
  const bare = tableWith((text) => text.replace(/ {2}claude_alias_lead:\n(?: {4}.*\n)+/, ""));
  assert.equal(bare.claudeAliasLead, undefined);
  for (const { alias, capability } of PAIRS) {
    assert.equal(resolveClaudeModelAlias(alias, bare), bare.claudeCandidates?.[capability]?.[0]);
  }
});

test("an alias lead outside its capability's candidates is refused when the table loads", () => {
  assert.throws(() => withLead("balanced", "claude-opus-5-5"), (error: unknown) => error instanceof MountsError
    && /'capabilities\.claude_alias_lead\.balanced' must name a model in 'capabilities\.claude_candidates\.balanced'/.test(error.message));
  assert.throws(() => tableWith((text) => text.replace(/( {2}claude_alias_lead:\n)/, "$1    nonsense: claude-opus-5-5\n")), MountsError);
  assert.throws(() => tableWith((text) => text.replace(/ {2}claude_alias_lead:\n(?: {4}.*\n)+/, "  claude_alias_lead: [claude-opus-5-5]\n")),
    /'capabilities\.claude_alias_lead' must be a mapping/);
});

test("a Claude spawn hands the CLI the next candidate, so an unavailable release runs on the previous model", async () => {
  const parent = [tmpdir(), dirname(REPO_ROOT)].find((candidate) => gitWorkTreeAncestor(candidate) === undefined);
  assert.ok(parent, "the test host must provide a scratch parent outside every Git work tree");
  const last = TABLE.claudeCandidates!.balanced!.at(-1)!;
  for (const [model, expected] of [...PAIRS.map(({ release, previous }) => [release, previous] as const), [last, undefined] as const]) {
    const root = mkdtempSync(join(parent, "rmd-claude-next-"));
    mkdirSync(dirname(mountsPath(root)), { recursive: true });
    writeFileSync(mountsPath(root), TABLE_TEXT);
    let options: { model?: string; fallbackModel?: string } | undefined;
    try {
      const result = await spawnWorker({
        cwd: root, permissionMode: "bypassPermissions" as const, settingsFile: join(REPO_ROOT, "settings", "worker.json"),
        prompt: "work", model, effort: "medium", config: { claudeBin: "/unused", root } as never,
        providerRouting: { readClaudeHealth: async () => reading([]), now: () => NOW },
        claudeExecutable: {
          cache: createClaudeExecutableCache(),
          deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] },
        },
        keychain: { platform: "linux" as const, readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
        queryFn: ((input: { options: typeof options }) => {
          options = input.options;
          return (async function* () {
            yield { type: "assistant", message: { model: expected ?? model, content: [{ type: "text", text: "done" }] } };
            yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
          })();
        }) as never,
      } as SpawnWorkerArgs);
      assert.equal(options?.model, model);
      assert.equal(options?.fallbackModel, expected);
      assert.equal(result.routedModel, model, "the row keeps the model that was asked for");
      assert.equal(result.servedModel, expected ?? model, "and names the model that answered");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("the judge replay prices the 5.6 models at half their list price", () => {
  assert.deepEqual([batchPriceFor("claude-opus-5-6")?.inputUsdPerMillion, batchPriceFor("claude-opus-5-6")?.outputUsdPerMillion], [2, 10]);
  assert.deepEqual([batchPriceFor("claude-sonnet-5-6")?.inputUsdPerMillion, batchPriceFor("claude-sonnet-5-6")?.outputUsdPerMillion], [1, 5]);
});
