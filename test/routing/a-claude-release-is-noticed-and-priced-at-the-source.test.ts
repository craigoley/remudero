import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  buildModelReleaseWatch,
  CLAUDE_PRICING_URL,
  CLAUDE_RELEASE_STATE_FILENAME,
  MAX_CLAUDE_DOC_BYTES,
  classifyClaudeReleases,
  parseClaudeLifecycle,
  parseClaudePricing,
  readClaudeDoc,
  readClaudeReleaseState,
  watchClaudeReleases,
} from "#src/lib/claude-release-watch.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { SuccessorAlert } from "#src/lib/model-availability.js";
import { claudeAliasLeadOf, claudeModelDisplayName, loadMounts, mountsPath } from "#src/lib/mounts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CLOCK = fixedClock(Date.parse("2026-12-21T12:00:00Z"));
const LEADS = {
  economy: ["claude-haiku-5-5", "claude-haiku-4-5-20251001"],
  balanced: ["claude-sonnet-5-5", "claude-sonnet-4-5-20250929"],
  frontier: ["claude-opus-5-5"],
};

// The vendor's two tables, cut to the rows and columns these tests read. The model names after 5.5 are made up.
const pricing = (...rows: string[]): string => [
  "# Pricing", "", "## Model pricing", "", "The following table shows pricing for all Claude models:", "",
  "| Model | Base input tokens | 5m cache writes | Output tokens |", "| :---- | :---- | :---- | :---- |",
  "| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $20 / MTok |",
  "| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $10 / MTok |",
  "| Claude Haiku 5.5 (prompts up to 100k tokens) | $0.10 / MTok | $0.125 / MTok | $0.50 / MTok |",
  "| Claude Haiku 5.5 (prompts over 100k tokens) | $0.50 / MTok | $0.625 / MTok | $2.50 / MTok |",
  ...rows, "", "## Batch", "", "| Claude Opus 9.9 | $1 / MTok | $1 / MTok | $1 / MTok |",
].join("\n");
const lifecycle = (...rows: string[]): string => [
  "## Model status", "", "| API model name | Current state | Deprecated | Tentative retirement date |", "| :---- | :---- | :---- | :---- |",
  "| claude-opus-5-5 | Active | N/A | Not sooner than September 22, 2027 |",
  "| claude-sonnet-5-5 | Active | N/A | Not sooner than September 28, 2027 |",
  "| `claude-haiku-5-5` | Active | N/A | Not sooner than October 7, 2027 |",
  "| claude-haiku-4-5-20251001 | Active | N/A | Not sooner than October 15, 2026 |",
  ...rows,
].join("\n");

const classify = (prices: string[], states: string[], today = "2026-12-21") =>
  classifyClaudeReleases({ claudeCandidates: LEADS }, { pricing: pricing(...prices), lifecycle: lifecycle(...states) }, today);

test("a Claude successor at the lead's price is cleared for a trial and a dearer one goes to the operator", () => {
  const { releases } = classify(
    ["| Claude Opus 6 | $4 / MTok | $5 / MTok | $20 / MTok |", "| Claude Sonnet 6 | $3 / MTok | $4 / MTok | $10 / MTok |"],
    ["| claude-opus-6 | Active | N/A | To be announced |", "| claude-sonnet-6 | Active | N/A | To be announced |",
      "| claude-haiku-6 | Active | N/A | To be announced |"],
  );
  assert.deepEqual(releases.map(({ model, incumbent, capability, decision }) => ({ model, incumbent, capability, decision })), [
    { model: "claude-haiku-6", incumbent: "claude-haiku-5-5", capability: "economy", decision: "wait" },
    { model: "claude-sonnet-6", incumbent: "claude-sonnet-5-5", capability: "balanced", decision: "operator" },
    { model: "claude-opus-6", incumbent: "claude-opus-5-5", capability: "frontier", decision: "trial" },
  ]);
  assert.match(releases[1]!.reason, /claude-sonnet-6 costs \$3 in \/ \$10 out per 1M; claude-sonnet-5-5 costs \$2 in \/ \$10 out per 1M/);

  // The table lists a release under trial ahead of the lead its aliases still start at: the lead is what the release is compared with.
  const pages = { pricing: pricing("| Claude Opus 6 | $4 / MTok | $5 / MTok | $20 / MTok |"), lifecycle: lifecycle("| claude-opus-6 | Active | N/A | To be announced |") };
  const listedFirst = (lead: string) => classifyClaudeReleases({ claudeCandidates: { frontier: ["claude-opus-6", "claude-opus-5-5"] }, claudeAliasLead: { frontier: lead } },
    pages, "2026-12-21").releases.map(({ model, incumbent, decision }) => ({ model, incumbent, decision }));
  assert.deepEqual(listedFirst("claude-opus-5-5"), [{ model: "claude-opus-6", incumbent: "claude-opus-5-5", decision: "trial" }]);
  assert.deepEqual(listedFirst("claude-opus-6"), [], "it stops being a release once the aliases start at it");
});

test("a release listed ahead of its lead is still a release, and stops being one when the lead moves to it", () => {
  const pages = { pricing: pricing("| Claude Opus 6 | $4 / MTok | $5 / MTok | $20 / MTok |"),
    lifecycle: lifecycle("| claude-opus-6 | Active | N/A | To be announced |") };
  const found = (lead: string) => classifyClaudeReleases({ claudeCandidates: { frontier: ["claude-opus-6", "claude-opus-5-5"] },
    claudeAliasLead: { frontier: lead } }, pages, "2026-12-21").releases.map(({ model, incumbent, decision }) => ({ model, incumbent, decision }));
  assert.deepEqual(found("claude-opus-5-5"), [{ model: "claude-opus-6", incumbent: "claude-opus-5-5", decision: "trial" }]);
  assert.deepEqual(found("claude-opus-6"), []);
});

test("a successor with one dearer tier, or a different number of tiers, is not the same price", () => {
  const states = ["| claude-haiku-6 | Active | N/A | To be announced |"];
  const small = "| Claude Haiku 6 (prompts up to 100k tokens) | $0.10 / MTok | $0.125 / MTok | $0.50 / MTok |";
  const decisionFor = (...rows: string[]) => classify(rows, states).releases[0]?.decision;
  assert.equal(decisionFor(small, "| Claude Haiku 6 (prompts over 100k tokens) | $0.50 / MTok | $0.625 / MTok | $2.50 / MTok |"), "trial");
  assert.equal(decisionFor(small, "| Claude Haiku 6 (prompts over 100k tokens) | $0.50 / MTok | $0.625 / MTok | $2.60 / MTok |"), "operator");
  assert.equal(decisionFor(small), "operator");
});

test("the newest active model of a family is the release, and a retired or human-gated one never is", () => {
  const { releases } = classify(
    ["| Claude Opus 6 | $4 / MTok | $5 / MTok | $20 / MTok |", "| Claude Opus 6.1 | $4 / MTok | $5 / MTok | $20 / MTok |"],
    ["| claude-opus-6 | Active | N/A | To be announced |", "| claude-opus-6-1 | Active | N/A | To be announced |",
      "| claude-sonnet-7 | Retired | June 9, 2026 | June 9, 2026 |", "| claude-fable-9 | Active | N/A | To be announced |"],
  );
  assert.deepEqual(releases.map((release) => release.model), ["claude-opus-6-1"]);
});

test("a routed candidate is retired by the vendor's state or by its announced day", () => {
  const announced = ["| claude-sonnet-4-5-20250929 | Deprecated | September 30, 2026 | November 30, 2026 |"];
  assert.deepEqual(classify([], announced, "2026-11-29").retired, []);
  assert.deepEqual(classify([], announced, "2026-11-30").retired,
    [{ model: "claude-sonnet-4-5-20250929", capability: "balanced", retiredOn: "2026-11-30" }]);
  assert.deepEqual(classify([], ["| claude-sonnet-4-5-20250929 | Retired | N/A | To be announced |"]).retired,
    [{ model: "claude-sonnet-4-5-20250929", capability: "balanced", retiredOn: null }]);
});

test("a page whose table moved refuses the reading instead of saying nothing is new", () => {
  const pages = { pricing: pricing(), lifecycle: lifecycle() };
  assert.throws(() => classifyClaudeReleases({ claudeCandidates: LEADS }, { ...pages, pricing: "# Pricing\n" }, "2026-12-21"), /pricing page has no row for claude-haiku-5-5/);
  assert.throws(() => classifyClaudeReleases({ claudeCandidates: LEADS }, { ...pages, lifecycle: "## Model status\n" }, "2026-12-21"), /lifecycle page has no row for claude-haiku-5-5/);
  // A page that keeps a listed newer release but drops the lead the aliases start at is refused too.
  const newerFirst = { claudeCandidates: { frontier: ["claude-opus-6", "claude-opus-5-5"] }, claudeAliasLead: { frontier: "claude-opus-5-5" } };
  const both = { pricing: pricing("| Claude Opus 6 | $4 / MTok | $5 / MTok | $20 / MTok |"), lifecycle: lifecycle("| claude-opus-6 | Active | N/A | To be announced |") };
  const without = (page: string, row: string) => page.split("\n").filter((line) => !line.startsWith(row)).join("\n");
  assert.equal(classifyClaudeReleases(newerFirst, both, "2026-12-21").releases.length, 1, "the positive control: with both rows the page reads");
  assert.throws(() => classifyClaudeReleases(newerFirst, { ...both, pricing: without(both.pricing, "| Claude Opus 5.5 |") }, "2026-12-21"), /pricing page has no row for claude-opus-5-5/);
  assert.throws(() => classifyClaudeReleases(newerFirst, { ...both, lifecycle: without(both.lifecycle, "| claude-opus-5-5 |") }, "2026-12-21"), /lifecycle page has no row for claude-opus-5-5/);
  assert.equal(parseClaudePricing(pages.pricing.replace("Output tokens", "Generated")).size, 0, "a renamed column is not read as a price");
  assert.equal(parseClaudePricing(pages.pricing).has("Opus 9.9"), false, "a later table is not the model table");
  assert.deepEqual(parseClaudeLifecycle("## Model status\n| a | b |\n| - | - |\n| claude-opus-6 | Paused | N/A | N/A |"), [{ model: "claude-opus-6", state: "unknown", stateText: "Paused" }]);
});

function checkout(t: TestContext): { root: string; stateDir: string } {
  const { dir: root } = ownedFixtureDir(t, "claude-release-watch");
  mkdirSync(join(root, ".remudero"));
  mkdirSync(join(root, "state"));
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(root));
  return { root, stateDir: join(root, "state") };
}

/** Both pages for the checkout's real leads, plus one made-up frontier successor at `inputUsd`. */
function vendorPages(root: string, inputUsd: number): (url: string) => Promise<string> {
  const ladder = loadMounts(mountsPath(root)).capabilities!;
  const leads = Object.keys(ladder.claudeCandidates!).map((capability) => claudeAliasLeadOf(ladder, capability)!);
  const row = (name: string, input: number) => `| Claude ${name} | $${input} / MTok | $20 / MTok |`;
  const prices = ["## Model pricing", "| Model | Base input tokens | Output tokens |", "| - | - | - |",
    ...leads.map((id) => row(claudeModelDisplayName(id)!, 4)), row("Opus 998", inputUsd)].join("\n");
  const states = ["## Model status", "| API model name | Current state | Deprecated | Tentative retirement date |", "| - | - | - | - |",
    ...[...leads, "claude-opus-998"].map((id) => `| ${id} | Active | N/A | To be announced |`)].join("\n");
  return async (url) => (url === CLAUDE_PRICING_URL ? prices : states);
}

test("the daily watch keeps its reading and asks once about a dearer successor", async (t) => {
  const { root, stateDir } = checkout(t);
  const statePath = join(stateDir, CLAUDE_RELEASE_STATE_FILENAME);
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const alerts: SuccessorAlert[] = [];
  const delivered: Array<string | null> = [null, "https://github.test/issues/1"];
  const pass = () => watchClaudeReleases({
    checkoutRoot: root, statePath, clock: CLOCK, readDoc: vendorPages(root, 9),
    ledger: (row) => rows.push(row), alert: (alert) => { alerts.push(alert); return delivered.shift() ?? null; },
  });
  assert.equal((await pass()).releases[0]?.decision, "operator");
  assert.deepEqual(readClaudeReleaseState(statePath)?.asked, [], "an undelivered ask is raised again");
  await pass();
  await pass();
  assert.equal(alerts.length, 2, "a delivered ask is not repeated");
  assert.match(alerts[1]!.nextStep, /decide whether to trial claude-opus-998, which costs more than claude-opus-/);
  assert.deepEqual(readClaudeReleaseState(statePath)?.asked, ["claude-opus-998"]);
  assert.deepEqual(rows.filter((row) => row.step === "model.successor.alerted").map((row) => row.issue_url), ["https://github.test/issues/1"]);
  assert.ok(rows.some((row) => row.step === "model.successor.read" && row.model === "claude-opus-998" && row.decision === "operator"));
});

test("a page that cannot be read refuses the pass and leaves the last reading in place", async (t) => {
  const { root, stateDir } = checkout(t);
  const statePath = join(stateDir, CLAUDE_RELEASE_STATE_FILENAME);
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const base = { checkoutRoot: root, statePath, clock: CLOCK, ledger: (row: { step: string }) => void rows.push(row) };
  await watchClaudeReleases({ ...base, readDoc: vendorPages(root, 4) });
  const kept = readClaudeReleaseState(statePath);
  assert.equal(kept?.releases[0]?.decision, "trial");
  const refused = await watchClaudeReleases({ ...base, readDoc: async () => { throw new Error("HTTP 503"); } });
  assert.equal(refused.status, "refused");
  assert.match(refused.refusedReason ?? "", /HTTP 503/);
  assert.deepEqual(readClaudeReleaseState(statePath), kept);
  assert.equal(rows.at(-1)?.step, "model.successor.refused");
  writeFileSync(statePath, "{torn");
  assert.equal(readClaudeReleaseState(statePath), undefined);
});

test("a docs page is read over HTTP, and an error, an empty or an oversized answer is refused", async (t) => {
  const answers = [new Response("| table |"), new Response("gone", { status: 404 }), new Response(null), new Response(new Uint8Array(MAX_CLAUDE_DOC_BYTES + 1))];
  t.mock.method(globalThis, "fetch", async () => answers.shift()!);
  assert.equal(await readClaudeDoc(CLAUDE_PRICING_URL), "| table |");
  await assert.rejects(readClaudeDoc(CLAUDE_PRICING_URL), /returned HTTP 404/);
  await assert.rejects(readClaudeDoc(CLAUDE_PRICING_URL), /returned no body/);
  await assert.rejects(readClaudeDoc(CLAUDE_PRICING_URL), /exceeds \d+ bytes/);
});

test("the measurement cadence's model watch reads the release pages beside the provider catalogs", async (t) => {
  const { root, stateDir } = checkout(t);
  const rows: Array<{ step: string; [key: string]: unknown }> = [];
  const pages = vendorPages(root, 4);
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => new Response(await pages(String(input))));
  const config = { claudeBin: "/unused", root, workerProviders: { enabled: ["claude"] } } as unknown as Config;
  const watch = buildModelReleaseWatch({ checkoutRoot: root, stateDir });
  const reading = await watch({ config, routedModels: [], statePath: join(stateDir, "successors.json"), ledger: (row) => rows.push(row) });
  assert.equal(reading.status, "measured");
  assert.ok(rows.some((row) => row.model === "claude-opus-998" && row.decision === "trial"));
  assert.ok(rows.some((row) => row.reason === "no catalog providers enabled"), "the provider catalogs are still read");
  await watch({ config, routedModels: [], statePath: join(stateDir, "successors.json") });
  assert.equal(readClaudeReleaseState(join(stateDir, CLAUDE_RELEASE_STATE_FILENAME))?.releases.length, 1);
});
