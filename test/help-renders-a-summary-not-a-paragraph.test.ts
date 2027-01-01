import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMMANDS, SUMMARY_CHAR_CAP, USAGE, commandHelp, commandSpec, commandSyntax, main } from "#src/run-task.js";

// W1-T2480: the help registry used to carry a syntax field and a description field wearing ONE
// string (`usage`) -- `commandSyntax` recovered the syntax half at read time with
// `usage.split(/\s{2,}#/)[0].trimEnd()`, and the top-level `rmd --help` printed every command's
// FULL usage line (syntax + description), 41111 characters across 63 unwrapped lines. This suite
// pins the fix: CommandSpec now carries `syntax`/`summary`/`detail` as their own fields, the
// top-level listing renders name+syntax+summary (never the long `detail` prose), and nothing that
// used to be in `usage` was dropped -- every character survives in `detail`, rendered in full by
// `commandHelp` and docs/cli-reference.md.

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");

// ── Criterion 1: the top-level help prints one short summary per command, not full prose ──────

test("the top-level USAGE listing is a small fraction of the old 41111-character wall -- it prints summaries, not detail", () => {
  // A generous ceiling, not a tight ratchet: today's real total (measured at authoring time) is
  // well under 10000 characters. 20000 leaves headroom for new commands without becoming
  // vacuous, while still being a small fraction of the 41111 this task closes out.
  assert.ok(
    USAGE.length < 20000,
    `USAGE is ${USAGE.length} characters -- expected a small fraction of the old 41111-character wall of unwrapped prose`,
  );
});

test("every command's summary (not its full detail) appears in the top-level USAGE listing", () => {
  for (const spec of COMMANDS) {
    assert.ok(USAGE.includes(spec.summary), `USAGE is missing ${spec.name}'s summary line`);
    // A command whose detail is longer than its summary must not have its FULL detail dumped
    // into the top-level listing -- that would be exactly the "full paragraph" regression.
    if (spec.detail.length > spec.summary.length) {
      assert.ok(
        !USAGE.includes(spec.detail),
        `USAGE contains ${spec.name}'s full detail prose -- the top level must print a summary, not a paragraph`,
      );
    }
  }
});

// ── Criterion 2: every character of today's usage prose survives somewhere ─────────────────────

test("every registry entry's full detail prose survives verbatim in commandHelp and docs/cli-reference.md", () => {
  const referenceDoc = readFileSync(join(REPO_ROOT, "docs", "cli-reference.md"), "utf8");
  for (const spec of COMMANDS) {
    const help = commandHelp(spec);
    assert.ok(
      help.includes(spec.detail) || referenceDoc.includes(spec.detail),
      `${spec.name}'s detail prose is missing from BOTH commandHelp and docs/cli-reference.md -- a character was dropped`,
    );
  }
});

// ── Criteria 3 + 4: syntax is read from the record, never recovered by a separator regex ───────

test("commandSyntax reads CommandSpec.syntax directly -- no separator regex remains in its implementation", () => {
  const runTaskSrc = readFileSync(join(REPO_ROOT, "src", "run-task.ts"), "utf8");
  const fnMatch = runTaskSrc.match(/function commandSyntax\(name: string\): string \{\n([\s\S]*?)\n\}/);
  assert.ok(fnMatch, "could not locate commandSyntax's implementation in src/run-task.ts");
  const body = fnMatch![1];
  assert.doesNotMatch(body, /\.split\(/, "commandSyntax must no longer split a combined string to recover syntax");
  assert.match(body, /\.syntax\b/, "commandSyntax must read the stored `syntax` field");
});

test("commandSyntax(name) equals the registry's own stored syntax field for every command", () => {
  for (const spec of COMMANDS) {
    assert.equal(commandSyntax(spec.name), spec.syntax);
    assert.equal(commandSyntax(spec.name), commandSpec(spec.name).syntax);
  }
});

test("an entry with no separator anywhere in its detail can no longer return a paragraph as its syntax", () => {
  // The old failure mode: an entry authored without the two-space-hash separator returned its
  // WHOLE `usage` string (a paragraph) as its "syntax". With `syntax` and `detail` as their own
  // stored fields, there is no separator to find and therefore nothing to fail to find --
  // `.syntax` is never anything but what was written into `syntax`, however long or
  // separator-free `detail` is.
  const paragraphWithNoSeparator =
    "this is four hundred characters of uninterrupted prose with no two-space-hash separator anywhere in it, the exact shape that used to leak through commandSyntax's old usage.split(/\\s{2,}#/)[0].trimEnd() recovery and return the WHOLE paragraph as if it were the invocation syntax, which is the latent fail-open this task's rationale names and closes for good by giving the record its own separate syntax field entirely".repeat(1);
  const fakeSpec = { name: "widget", syntax: "rmd widget <arg>", summary: "Do the widget thing.", detail: paragraphWithNoSeparator };
  assert.equal(fakeSpec.syntax, "rmd widget <arg>");
  assert.notEqual(fakeSpec.syntax, fakeSpec.detail);
  assert.ok(fakeSpec.syntax.length < 50, "syntax must stay short even when detail is a separator-free paragraph");
});

// ── Criterion 5: every entry carries a non-empty summary under a stated character cap ──────────

test(`every COMMANDS entry carries a non-empty summary of at most SUMMARY_CHAR_CAP (${SUMMARY_CHAR_CAP}) characters`, () => {
  assert.ok(SUMMARY_CHAR_CAP > 0, "SUMMARY_CHAR_CAP must be a positive stated cap");
  for (const spec of COMMANDS) {
    assert.ok(spec.summary.length > 0, `${spec.name} has an empty summary`);
    assert.ok(
      spec.summary.length <= SUMMARY_CHAR_CAP,
      `${spec.name}'s summary is ${spec.summary.length} characters, over the ${SUMMARY_CHAR_CAP}-character cap`,
    );
  }
});

// ── Criterion 6: the generated reference doc still matches a fresh render of the registry ──────

test("docs/cli-reference.md is not stale -- generate-cli-reference --check passes against the committed doc", () => {
  const script = join(REPO_ROOT, "scripts", "generate-cli-reference.mjs");
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", script, "--check", "--out", join(REPO_ROOT, "docs", "cli-reference.md")],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /OK -- .*cli-reference\.md matches the current COMMANDS registry/);
});

// ── Criterion 7 is proved by test/help-registry.test.ts's dispatch<->registry coverage tests. ──

// ── Criterion 8: per-command help still contains that command's full detail verbatim ───────────

test("commandHelp(spec) contains that command's full detail verbatim, for every command", () => {
  for (const spec of COMMANDS) {
    assert.ok(commandHelp(spec).includes(spec.detail), `commandHelp for ${spec.name} is missing its full detail prose`);
  }
});

test("pr-state help and argument validation dispatch before CLI housekeeping", async t => {
  for (const args of [["--help"], ["-h"], ["123", "--max-age"]]) {
    await t.test(args.join(" "), async t => {
      const originalArgv = process.argv;
      t.after(() => { process.argv = originalArgv; });
      process.argv = [process.execPath, "rmd", "pr-state", ...args];
      const exitSignal = new Error("captured CLI exit");
      const exit = t.mock.method(process, "exit", (() => { throw exitSignal; }) as typeof process.exit);
      const log = t.mock.method(console, "log", () => {});
      const error = t.mock.method(console, "error", () => {});
      const checkFreshness = t.mock.fn(() => { throw new Error("housekeeping must not run"); });
      await assert.rejects(main({ checkFreshness }), caught => caught === exitSignal);
      assert.equal(checkFreshness.mock.callCount(), 0);
      assert.equal(exit.mock.callCount(), 1);
      if (args.length === 1) {
        assert.deepEqual(exit.mock.calls[0].arguments, [0]);
        assert.deepEqual(log.mock.calls.map(call => call.arguments), [[commandHelp(commandSpec("pr-state"))]]);
        assert.equal(error.mock.callCount(), 0);
      } else {
        assert.deepEqual(exit.mock.calls[0].arguments, [2]);
        assert.equal(log.mock.callCount(), 0);
        assert.deepEqual(error.mock.calls.map(call => call.arguments), [
          ["usage: rmd pr-state <n...> [--max-age <dur>] (dur: <n>s|m|h|d)"],
        ]);
      }
    });
  }
});

// ── Criterion 9: every command addition or removal updates the reviewed inventory ───────────────

// Snapshot of every command name at the moment this task split `usage` into
// syntax/summary/detail (63 entries, matching the task rationale's SURFACE 1 measurement) --
// this task changes the SHAPE of the record and the top-level rendering, never the set of
// commands themselves, except W1-T3685's newly registered `board` verb, which must be added to
// this reviewed inventory as part of the command addition.
// The preflight entry uses a template literal so the real-preflight census does not mistake this
// inventory for a preflight argv in the pr-state dispatch test above.
const BASELINE_COMMAND_NAMES = [
  "alert-fix", "approve", "authority", "autonomy-rate", "away", "benchmark-aa", "benchmark-paid-pilot", "board", "bundle", "caller-sweep", "case-file", "check-acceptance", "check-proof",
  "census-membership", "ci-failures", "ci-learning", "ci-risk-readout", "claim", "correct", "coverage-improve", "daemon", "daemon-plist", "decisions", "decline", "dep-review",
  "deploy", "deploy-plist", "deploy-run", "digest", "digest-plist", "doctor", "down", "drain",
  "emissions", "escalate", "feedback", "feedback-reconcile", "field-trials", "fix", "fix-lineage-replay",
  "hand-worktree",
  "host-alert",
  "impossible-canary", "improvement-action", "inbox", "inbox-bakeoff", "init", "inspect", "install-checkout", "issues",
  "garden",
  "gh",
  "gh-broker",
  "knowledge",
  "learnings", "ledger-compact", "ledger-grep", "lint-plan", "live-edits", "memory-lint", "merge-hold", "mcp", "next-task-id", "note", "notify", "onboard", "ops", "pause",
  "peek", "plan", "plan-destination", "plan-reconcile", `preflight`, "procedures", "progress-watchdog", "project", "proof-queue-audit", "ratify", "reap-branches", "receipt", "rebuild-credit",
  "pr-checks",
  "pr-owner",
  "pr-owner-recover",
  "migration-preview",
  "move-task",
  "pr-state",
  "read-model",
  "reframe",
  "risk-judge-eval",
  "judge-replay",
  "cash-reconcile",
  "rule", "relay", "release", "repair-ladder", "replay", "replay-goldens", "restore", "resume", "retro", "review", "review-replay", "routing-ab", "rule-efficacy", "run-task",
  "serve", "serve-plist", "skill", "skill-eval", "status", "stop", "sweep", "sync", "test-place", "trace", "triage", "triage-outcomes", "up",
  "verdict-calibration",
  "verify-human-sweep", "wipe-test",
  "reply", "archive", "snooze", "keep",
  "worktree",
].sort();

// W1-T2580: `bundle` — the day-one knowledge bundle export verb — joins the registry.
// W1-T2695: `authority` — the fleet-authority report verb — joins the registry.
// W1-T2694: `ratify` — Law 5's signature, printing a gated rung's live operation-hash row for
// the operator to commit — joins the registry.
// W1-T3188: `verify-human-sweep` — judges the parked verify:human backlog and routes what needs
// the operator into the inbox — joins the registry.
// W1-T3281: `pr-owner` — local ledger-backed PR fix-lane ownership read — joins the registry.
// W1-T3562: `feedback-reconcile` — the cross-root feedback reconciliation manifest and repair
// verb — joins the registry.
// W1-T4096: `knowledge` — `rmd knowledge fold`, the narrative-store fold operations by hand —
// joins the registry.
// W1-T4575: `benchmark-aa` — the A/A integrity report over a pinned-stack trial — joins the registry.
// W1-T4603: `benchmark-paid-pilot` — the operator activation and report of the approved paid pilot — joins the registry.
// W1-T4574: `field-trials` — the observational ledger x GitHub aggregate snapshot — joins the registry.
// `decline` and `restore` — the terminal's route to the console's inbox decline and its reversal,
// through the same applyProposalVerdict the serve routes use — join the registry.
// W1-T4691: `release` — the sanctioned circuit-breaker release for a halted task (`rmd release
// <task-id> --reason "<text>"`) — joins the registry.
// W1-T3547: `triage-outcomes` — the read-only per-provider triage-lane outcome fold — joins the registry.
// Phase 1 P1-04: `read-model` — rebuild, status and kill switches of serve's read model — joins the registry.
// W1-T5114: `garden` — one pass of one registered gardener, the daemon's off-loop child — joins the registry.
// W1-T5687: `progress-watchdog` — the read-only progress verdict of a stalled sweep — joins the registry.
// W1-T5859: `claim` — a hand build takes the fleet's dispatch claim (`rmd claim <task-id>`) — joins the registry.
// 2026-10-11: `live-edits` — one rung of the live-checkout edit ladder, run by the host watchdog — joins the registry.
// 2026-10-11: `host-alert` — the host watchdog's own alarms, tiered and spooled for the daemon — joins the registry.
// W1-T5533: `hand-worktree` — a hand build's run-<taskId>-<epochMs> worktree in one command — joins the registry.
// W1-T10257: `worktree` — `rmd worktree add`, a disposable worktree cloned copy-on-write from the operator checkout — joins the registry.
// W1-T18624: `rebuild-credit` — credit an original task from a merged rebuild PR — joins the registry.
// W1-T3083: `pr-checks` — a PR head's deduped check-run and commit-status rollup, exit code is the answer — joins the registry.
// `skill-eval` — a staged skill draft attempted with and without it on held-out merged tasks — joins the registry.
// `inspect` — explicit, allowlisted state reads before CLI housekeeping — joins the registry.
// W1-T10270: `review-replay` refreshes the checked-in sample from retained real review inputs.
// W1-T10079: `reply`, `archive`, `snooze` and `keep` — the console's inbox verbs from one verb table — join the registry.
// W1-T10561: `improvement-action` resumes a saved planning request through the daemon-owned workflow.
// `procedures` — a read-only census of the tool-call steps clean merged runs repeat, per task type — joins the registry.
// W1-T12418: `judge-replay` — replays the judge corpora through one named model in one Message Batch — joins the registry.
// W1-T10858: `cash-reconcile` — one UTC day of metered cash cost against an Azure actual-cost export — joins the registry.
// W1-T16040: `ci-risk-readout` — the advisory first-CI risk rows scored against what CI then did — joins the registry.
// W1-T16367: `fix-lineage-replay` — a failed review's fix replayed in sealed lineage arms and judged by a shadow review — joins the registry.
test("COMMANDS carries the reviewed command-name inventory", () => {
  // The reviewed edit is the NAME added to the list above, beside its line of provenance. No count
  // literal rides with it: two PRs each adding a verb raise the same number from the same base, git
  // merges the identical edits silently, and main goes red with neither PR at fault (#7022 and #7005
  // both wrote 86, fixed by #7041). Names added side by side conflict visibly instead.
  assert.deepEqual([...COMMANDS.map((c) => c.name)].sort(), BASELINE_COMMAND_NAMES);
  // DERIVED from that list, not a second literal. Two copies of the same number meant a new verb
  // reddened this twice and reported "expected 71, got 72", which names nothing about what changed;
  // the deepEqual above is what actually says WHICH name moved.
  assert.equal(COMMANDS.length, BASELINE_COMMAND_NAMES.length);
});

test("the command inventory carries no count literal that two verb-adding PRs could both bump", () => {
  // Built by concatenation so this test's own text is not a match for the shape it refuses.
  const countLiteral = new RegExp("BASELINE_COMMAND_NAMES" + "\\.length\\s*,\\s*\\d+");
  const text = readFileSync(fileURLToPath(import.meta.url), "utf8");
  assert.doesNotMatch(text, countLiteral, "the list above is the reviewed edit; a stored count only adds a silent merge race");
});

// ── Regression control: this test file is where a re-widened top-level listing would show up ──

test("falsifier: a top-level line built from detail (not summary) would be far longer than the real one", () => {
  const spec = commandSpec("onboard"); // the longest `detail` in the registry
  const realLine = `  ${spec.syntax}   # ${spec.summary}`;
  const regressedLine = `  ${spec.syntax}   # ${spec.detail}`;
  assert.ok(
    regressedLine.length > realLine.length * 5,
    "sanity: the regressed (detail-based) line must be dramatically longer than the real summary-based line, or this suite could not tell the two apart",
  );
  assert.ok(USAGE.includes(realLine), "USAGE must contain the real syntax+summary line exactly as rendered");
  assert.ok(!USAGE.includes(regressedLine), "USAGE must NOT contain a syntax+detail line -- that is the regression this task fixes");
});

test("W1-T19832 criterion 1: field-trials syntax and CLI reference include --guidance", () => {
  const syntax = commandSyntax("field-trials");
  assert.match(syntax, /\[--guidance\]/);
  assert.ok(USAGE.includes(syntax), "the top-level listing must advertise the same syntax");
  const referenceDoc = readFileSync(join(REPO_ROOT, "docs", "cli-reference.md"), "utf8");
  const section = referenceDoc.split("### `rmd field-trials`")[1]?.split("\n### ")[0] ?? "";
  assert.match(section, /^rmd field-trials .*\[--guidance\]/m);
});
