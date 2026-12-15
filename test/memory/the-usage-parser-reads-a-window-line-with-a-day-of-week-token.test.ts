// W1-T16874. Since 2026-12-11 the fleet CLI's `/usage` panel prints a `· day N of M ·` token between
// "used" and the reset clause of a window line, and parseUsage threw on every such read. These tests feed
// the production parser the host's panel (the weekly-only fixture W1-T13418 captured) with the window
// lines the host printed, and pin every form origin/main already read or refused.
//
// Which lines are captured and which are built: the two all-models lines with the token
// ("7% used · day 1 of 7 · resets Dec 20, 5am (UTC)" and "41% used · day 6 of 7 · resets Dec 13, 4:59am (UTC)")
// are verbatim from the host's usage.probe_failed rows. The probe row names only the first failing line,
// so the per-model (Fable) and session lines with the token are BUILT by inserting the same token into
// lines this repository already holds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  NO_USAGE_PANEL_REASON,
  UsageParseError,
  parseUsage,
  readUsagePreferringSdk,
  sdkProbeSnapshot,
  type UsageSnapshot,
} from "#src/lib/headroom.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const fixture = (name: string): string => readFileSync(join(REPO_ROOT, "test/fixtures/usage", name), "utf8");
const WEEKLY_ONLY_OUTPUT = fixture("usage-weekly-only-no-session.txt");
const RESETLESS_OUTPUT = fixture("usage-resetless-weekly.txt");
const NO_PANEL_OUTPUT = fixture("usage-no-account-panel.txt");

const FIXTURE_ALL_MODELS = "Current week (all models): 41% used · resets Dec 13, 5am (UTC)";
const FIXTURE_FABLE = "Current week (Fable): 0% used · resets Dec 13, 5am (UTC)";

// Captured on the fleet host (usage.probe_failed rows, 2026-12-11 and 2026-12-13).
const HOST_ALL_MODELS_DAY_1 = "Current week (all models): 7% used · day 1 of 7 · resets Dec 20, 5am (UTC)";
const HOST_ALL_MODELS_DAY_6 = "Current week (all models): 41% used · day 6 of 7 · resets Dec 13, 4:59am (UTC)";
// Built: the token inserted into a per-model line and a session line this repository already holds.
const BUILT_FABLE_DAY_1 = "Current week (Fable): 0% used · day 1 of 7 · resets Dec 20, 5am (UTC)";
const BUILT_SESSION_DAY_1 = "Current session: 42% used · day 1 of 7 · resets Jul 14, 8:00pm (America/New_York)";

const DAY_TOKEN = / · day \d+ of \d+/;

/** The host's weekly-only panel with its window lines replaced, every other line as captured. */
function hostPanel(allModels: string, fable: string, session?: string): string {
  const out = WEEKLY_ONLY_OUTPUT.replace(FIXTURE_ALL_MODELS, allModels).replace(FIXTURE_FABLE, fable);
  assert.ok(out.includes(allModels) && out.includes(fable), "both window lines were replaced in the captured panel");
  return session === undefined ? out : out.replace(allModels, `${session}\n${allModels}`);
}

const withoutToken = (text: string): string => text.split("\n").map((line) => line.replace(DAY_TOKEN, "")).join("\n");

// The SDK answer the host returned beside these panels: no rate limits, so the daemon reads the CLI.
const NO_LIMITS_ANSWER = {
  session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 812, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
  subscription_type: "max",
  rate_limits_available: true,
  rate_limits: null,
  behaviors: null,
};

/** The daemon probe's order: the SDK half first, the CLI parse only when the SDK gives no snapshot. */
async function readThroughProbe(cli: string): Promise<{ snap: UsageSnapshot | undefined; stages: string[] }> {
  const stages: string[] = [];
  const snap = await readUsagePreferringSdk(
    async (sink) => sdkProbeSnapshot(NO_LIMITS_ANSWER, sink),
    () => parseUsage(cli),
    (stage) => { stages.push(stage); },
    () => false,
  );
  return { snap, stages };
}

const unreadable = (text: string, reason: string) => (e: unknown): boolean => {
  assert.ok(e instanceof UsageParseError, `a UsageParseError for ${JSON.stringify(text)}`);
  assert.equal(e.message, reason);
  return true;
};

// ── criterion 1 ──────────────────────────────────────────────────────────────────────────────────────

test("W1-T16874 criterion 1: the host's window line with a day token reads as the same window without it", async () => {
  const panel = hostPanel(HOST_ALL_MODELS_DAY_1, FIXTURE_FABLE);
  const snap = parseUsage(panel);
  assert.deepEqual(snap, {
    billingMode: "subscription",
    weekly: [
      { label: "all models", percentUsed: 7, resetsAt: "Dec 20, 5am", tz: "UTC" },
      { label: "Fable", percentUsed: 0, resetsAt: "Dec 13, 5am", tz: "UTC" },
    ],
  });
  assert.deepEqual(snap, parseUsage(withoutToken(panel)), "the same fields as the line with the token removed");

  const probed = await readThroughProbe(panel);
  assert.deepEqual(probed.snap, snap, "the daemon probe's CLI fallback returns the reading");
  assert.deepEqual(probed.stages, ["sdk"], "only the SDK half reports; the CLI half reads");
});

test("W1-T16874 criterion 1: a session line, a per-model line and the day-6 line with the token read as without it", () => {
  const cases: Array<{ text: string; expected: UsageSnapshot }> = [
    {
      text: hostPanel(HOST_ALL_MODELS_DAY_1, BUILT_FABLE_DAY_1),
      expected: {
        billingMode: "subscription",
        weekly: [
          { label: "all models", percentUsed: 7, resetsAt: "Dec 20, 5am", tz: "UTC" },
          { label: "Fable", percentUsed: 0, resetsAt: "Dec 20, 5am", tz: "UTC" },
        ],
      },
    },
    {
      text: hostPanel(HOST_ALL_MODELS_DAY_1, BUILT_FABLE_DAY_1, BUILT_SESSION_DAY_1),
      expected: {
        billingMode: "subscription",
        session: { percentUsed: 42, resetsAt: "Jul 14, 8:00pm", tz: "America/New_York" },
        weekly: [
          { label: "all models", percentUsed: 7, resetsAt: "Dec 20, 5am", tz: "UTC" },
          { label: "Fable", percentUsed: 0, resetsAt: "Dec 20, 5am", tz: "UTC" },
        ],
      },
    },
    {
      text: hostPanel(HOST_ALL_MODELS_DAY_6, FIXTURE_FABLE),
      expected: {
        billingMode: "subscription",
        weekly: [
          { label: "all models", percentUsed: 41, resetsAt: "Dec 13, 4:59am", tz: "UTC" },
          { label: "Fable", percentUsed: 0, resetsAt: "Dec 13, 5am", tz: "UTC" },
        ],
      },
    },
  ];
  for (const { text, expected } of cases) {
    const snap = parseUsage(text);
    assert.deepEqual(snap, expected);
    assert.deepEqual(snap, parseUsage(withoutToken(text)), "the same fields as the lines with the token removed");
  }
});

// ── criterion 2 ──────────────────────────────────────────────────────────────────────────────────────

test("W1-T16874 criterion 2: every form origin/main parses returns exactly origin/main's snapshot", () => {
  const ws0 = [
    "You are currently using your subscription to power your Claude Code usage",
    "Current session: 42% used · resets Jul 14, 8:00pm (America/New_York)",
    "Current week (all models): 63% used · resets Jul 18, 12:00am",
    "Current week (Sonnet): 27% used · resets Jul 18, 12:00am",
    "Last 24h · 812 requests · 9 sessions · Last 7d · 41 sessions",
  ].join("\n");
  const november = [
    "You are currently using your subscription to power your Claude Code usage",
    "",
    "Current week (all models): 69% used · resets Nov 15, 4:59am (UTC)",
    "Current week (Fable): 0% used · resets Nov 15, 5am (UTC)",
    "",
    "What's contributing to your usage?",
  ].join("\n");
  const cases: Array<{ name: string; text: string; expected: UsageSnapshot }> = [
    {
      name: "test/headroom.test.ts session, all-models and Sonnet lines",
      text: ws0,
      expected: {
        billingMode: "subscription",
        session: { percentUsed: 42, resetsAt: "Jul 14, 8:00pm", tz: "America/New_York" },
        weekly: [
          { label: "all models", percentUsed: 63, resetsAt: "Jul 18, 12:00am" },
          { label: "Sonnet", percentUsed: 27, resetsAt: "Jul 18, 12:00am" },
        ],
      },
    },
    {
      name: "test/headroom.test.ts with the Fable label",
      text: ws0.replace("Current week (Sonnet):", "Current week (Fable):"),
      expected: {
        billingMode: "subscription",
        session: { percentUsed: 42, resetsAt: "Jul 14, 8:00pm", tz: "America/New_York" },
        weekly: [
          { label: "all models", percentUsed: 63, resetsAt: "Jul 18, 12:00am" },
          { label: "Fable", percentUsed: 27, resetsAt: "Jul 18, 12:00am" },
        ],
      },
    },
    {
      name: "test/headroom.test.ts fractional percentages",
      text: "Current session: 7.5% used · resets soon\nCurrent week (all models): 0% used · resets later",
      expected: {
        billingMode: "unknown",
        session: { percentUsed: 7.5, resetsAt: "soon" },
        weekly: [{ label: "all models", percentUsed: 0, resetsAt: "later" }],
      },
    },
    {
      name: "test/fixtures/usage/usage-resetless-weekly.txt (test/headroom-resetless.test.ts)",
      text: RESETLESS_OUTPUT,
      expected: {
        billingMode: "subscription",
        session: { percentUsed: 13, resetsAt: "Jul 31 at 4:50pm", tz: "America/New_York" },
        weekly: [
          { label: "all models", percentUsed: 2, resetsAt: "Aug 2 at 1am", tz: "America/New_York" },
          { label: "Fable", percentUsed: 0 },
        ],
      },
    },
    {
      name: "test/routing/the-usage-probe-reads-the-current-usage-output.test.ts weekly lines",
      text: november,
      expected: {
        billingMode: "subscription",
        weekly: [
          { label: "all models", percentUsed: 69, resetsAt: "Nov 15, 4:59am", tz: "UTC" },
          { label: "Fable", percentUsed: 0, resetsAt: "Nov 15, 5am", tz: "UTC" },
        ],
      },
    },
    {
      name: "test/fixtures/usage/usage-weekly-only-no-session.txt, the weekly-only panel with no session line",
      text: WEEKLY_ONLY_OUTPUT,
      expected: {
        billingMode: "subscription",
        weekly: [
          { label: "all models", percentUsed: 41, resetsAt: "Dec 13, 5am", tz: "UTC" },
          { label: "Fable", percentUsed: 0, resetsAt: "Dec 13, 5am", tz: "UTC" },
        ],
      },
    },
  ];
  for (const { name, text, expected } of cases) {
    assert.deepEqual(parseUsage(text), expected, name);
  }
});

// ── criterion 3 ──────────────────────────────────────────────────────────────────────────────────────

test("W1-T16874 criterion 3: a window with no readable percentage, no panel or no weekly line stays unreadable under origin/main's reason", () => {
  const noPercent: Array<[label: string, tail: string]> = [
    ["all models", "unavailable"],
    ["all models", "-- used"],
    ["Fable", "quota exhausted"],
    ["all models", "day 1 of 7 · resets Dec 20"],
    ["all models", "-- used · day 1 of 7 · resets Dec 20, 5am (UTC)"],
    ["all models", "unavailable · day 1 of 7 · resets Dec 20, 5am (UTC)"],
  ];
  for (const [label, tail] of noPercent) {
    const line = `Current week (${label}): ${tail}`;
    const text = label === "Fable" ? hostPanel(FIXTURE_ALL_MODELS, line) : hostPanel(line, FIXTURE_FABLE);
    assert.throws(() => parseUsage(text), unreadable(text, `unparseable weekly (${label}) window: ${tail}`));
  }

  const session = "Current session: unavailable · day 1 of 7 · resets Jul 14, 8:00pm (America/New_York)";
  const withSession = hostPanel(FIXTURE_ALL_MODELS, FIXTURE_FABLE, session);
  assert.throws(() => parseUsage(withSession),
    unreadable(withSession, "unparseable session window: unavailable · day 1 of 7 · resets Jul 14, 8:00pm (America/New_York)"));

  assert.throws(() => parseUsage(NO_PANEL_OUTPUT), unreadable(NO_PANEL_OUTPUT, NO_USAGE_PANEL_REASON));
  const noWeekly = "You are currently using your subscription to power your Claude Code usage\nCurrent session: 5% used · resets 3pm\n";
  assert.throws(() => parseUsage(noWeekly), unreadable(noWeekly, "no 'Current week (…):' lines in /usage output"));
});

test("W1-T16874 criterion 3: only the day token is read between \"used\" and the reset clause; other text stays unreadable", () => {
  const tails = [
    "7% used · week 1 of 7 · resets Dec 20, 5am (UTC)",
    "7% used · day one of seven · resets Dec 20, 5am (UTC)",
    "7% used · day 1 · resets Dec 20, 5am (UTC)",
    "7% used · quota exhausted · resets Dec 20, 5am (UTC)",
  ];
  for (const tail of tails) {
    const text = hostPanel(`Current week (all models): ${tail}`, FIXTURE_FABLE);
    assert.throws(() => parseUsage(text), unreadable(text, `unparseable weekly (all models) window: ${tail}`));
  }
});
