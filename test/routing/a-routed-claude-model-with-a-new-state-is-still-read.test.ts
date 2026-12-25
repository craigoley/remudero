import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CLAUDE_PRICING_URL, CLAUDE_RELEASE_STATE_FILENAME, classifyClaudeReleases, readClaudeReleaseState, watchClaudeReleases } from "#src/lib/claude-release-watch.js";
import { fixedClock } from "#src/lib/clock.js";
import { claudeAliasLeadOf, claudeModelDisplayName, loadMounts, mountsPath } from "#src/lib/mounts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TODAY = "2026-12-23";
const pricing = (names: string[]): string => ["## Model pricing", "| Model | Base input tokens | Output tokens |", "| - | - | - |",
  ...names.map((name) => `| Claude ${name} | $4 / MTok | $20 / MTok |`)].join("\n");
const lifecycle = (states: Record<string, string>): string => ["## Model status",
  "| API model name | Current state | Deprecated | Tentative retirement date |", "| - | - | - | - |",
  ...Object.entries(states).map(([model, state]) => `| ${model} | ${state} | N/A | To be announced |`)].join("\n");

// Two families, each with a made-up newer release at the same price.
const LADDER = { claudeCandidates: { balanced: ["claude-sonnet-8"], frontier: ["claude-opus-8"] } };
const PRICES = pricing(["Sonnet 8", "Sonnet 9", "Opus 8", "Opus 9"]);
const read = (opusLead: string, opusRelease = "Active") => classifyClaudeReleases(LADDER, { pricing: PRICES, lifecycle: lifecycle({
  "claude-sonnet-8": "Active", "claude-sonnet-9": "Active", "claude-opus-8": opusLead, "claude-opus-9": opusRelease }) }, TODAY);
const found = (reading: ReturnType<typeof read>) => reading.releases.map(({ model, decision }) => `${model} ${decision}`);

test("a lead that Anthropic marks Legacy is read, and its successor is still cleared for a trial", () => {
  const reading = read("Legacy");
  assert.deepEqual(found(reading), ["claude-sonnet-9 trial", "claude-opus-9 trial"]);
  assert.deepEqual(reading.retired, [], "Legacy is not retired");
  assert.equal(reading.unknownStates, undefined, "Legacy is a word the page defines");
  assert.deepEqual(found(read("Active", "Legacy")), ["claude-sonnet-9 trial"], "a Legacy model is never the release");
});

test("one row with an unknown state is named and leaves every other family readable", () => {
  const lead = read("Sunset");
  assert.deepEqual(found(lead), ["claude-sonnet-9 trial", "claude-opus-9 trial"]);
  assert.deepEqual(lead.unknownStates, [{ model: "claude-opus-8", stateText: "Sunset" }]);
  const release = read("Active", "Preview");
  assert.deepEqual(found(release), ["claude-sonnet-9 trial"], "a model in an unknown state is never the release");
  assert.deepEqual(release.retired, [], "nor is it retired");
});

test("a page where no row has a known state is refused", () => {
  const moved = lifecycle({ "claude-sonnet-8": "N/A", "claude-opus-8": "N/A" });
  assert.throws(() => classifyClaudeReleases(LADDER, { pricing: PRICES, lifecycle: moved }, TODAY), /no row with a state this watch knows/);
});

test("the daily watch records an unknown state in the ledger and in its reading", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "claude-release-watch-state");
  for (const dir of [".remudero", "state"]) mkdirSync(join(root, dir));
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(root));
  const ladder = loadMounts(mountsPath(root)).capabilities!;
  const leads = Object.keys(ladder.claudeCandidates!).map((capability) => claudeAliasLeadOf(ladder, capability)!);
  const states = lifecycle({ ...Object.fromEntries(leads.map((id) => [id, "Active"])), [leads[0]!]: "Sunset" });
  const statePath = join(root, "state", CLAUDE_RELEASE_STATE_FILENAME);
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const reading = await watchClaudeReleases({ checkoutRoot: root, statePath, clock: fixedClock(Date.parse(`${TODAY}T12:00:00Z`)),
    ledger: (row) => void rows.push(row), readDoc: async (url) => (url === CLAUDE_PRICING_URL ? pricing(leads.map((id) => claudeModelDisplayName(id)!)) : states) });
  assert.equal(reading.status, "measured");
  assert.deepEqual(rows.filter((row) => row.state === "unknown").map(({ step, model, state_text }) => ({ step, model, state_text })),
    [{ step: "model.successor.read", model: leads[0], state_text: "Sunset" }]);
  assert.deepEqual(readClaudeReleaseState(statePath)?.unknownStates, [{ model: leads[0], stateText: "Sunset" }]);
});
