#!/usr/bin/env node
// scripts/console-parity-ratchet.mjs — W1-T2926 (rationale: this task's own plan shard).
//
// INVARIANT: every `COMMANDS` verb maps to a console route (declaredConsoleRoutes(), shared with
// test/route-registration.test.ts) OR carries a reason in {@link CLI_ONLY}; neither is UNMAPPED
// and always fails. THE RATCHET: {@link CLI_ONLY}'s key set may not grow past
// `scripts/console-parity-baseline.json` without the baseline being edited in the SAME PR (same
// discipline as scripts/comment-load-baseline.json) — a shrink is reported, never refused.
//
// A STEP, NOT A JOB: rides ci.yml's `comment-load-ratchet` job, beside
// the retired contract-coverage ratchet (W1-T3174, retired by W1-T4583) — a new ci.yml JOB needs ci-gate.yml too, and Standing rule 25
// refuses a workflow change beside a src/ product path.
//
// Run via `node --import tsx` (like scripts/generate-macro-skills.mjs): COMMANDS and
// declaredConsoleRoutes both live in .ts modules.
//
// FALSIFIER: test/console-parity-ratchet.test.ts.

import { readFileSync } from "node:fs";
import { COMMANDS } from "../src/run-task.ts";
import { declaredConsoleRoutes } from "../test/helpers/declared-routes.ts";
import { isMainModule } from "./lib/argv.mjs";

export const BASELINE_PATH = "scripts/console-parity-baseline.json";

/** verb -> the ONE declared console route ("METHOD /path", {@link declaredConsoleRoutes}'s own
 *  shape) that dispatches the SAME operator action, confirmed by reading the route's handler —
 *  never a name-alone guess. A route whose action genuinely differs from the verb (e.g.
 *  `GET /v1/plan/view` is a READ of the plan; `rmd plan` WRITES it) is deliberately absent here,
 *  even where the names coincide. */
export const ROUTE_MATCH = {
  status: "GET /v1/status",
  pause: "POST /v1/control/pause",
  resume: "POST /v1/control/resume",
  stop: "POST /v1/control/stop",
  "merge-hold": "POST /v1/merge-hold",
  feedback: "POST /v1/feedback",
  trace: "GET /v1/trace",
  inbox: "GET /v1/inbox",
  approve: "POST /v1/inbox/approve",
  // W1-T3351: the CLI verb and the console route write the SAME store through the SAME
  // `appendOperatorNote`, so this is genuine parity, not a cli-only carve-out. Pre-registered
  // AHEAD of the `note` COMMANDS entry — `classifyVerbs` iterates the verbs it is given, so this
  // row is inert until that verb lands. Falsifier: test/note-is-preregistered-as-console-routed.test.ts.
  note: "POST /v1/operator-notes/add",
  reframe: "POST /v1/inbox/reframe",
  // The CLI verbs and the console routes decide and record through the SAME applyProposalVerdict.
  decline: "POST /v1/inbox/decline",
  restore: "POST /v1/inbox/restore",
  // W1-T8831: console-only triage verbs; they have no CLI twin, so the rows are inert like `note` above until one lands.
  archive: "POST /v1/inbox/archive",
  snooze: "POST /v1/inbox/snooze",
  // W1-T10079: rmd keep and rmd reply perform the route's own action from the shared INBOX_VERBS table.
  keep: "POST /v1/inbox/keep",
  reply: "POST /v1/inbox/thread/reply",
  peek: "GET /v1/peek",
  replay: "GET /v1/replay",
  skill: "GET /v1/skills",
  drain: "POST /v1/drain/run",
};

const REASON_LOCAL_GIT_PLAN =
  "operator-shell-only: reads or writes the git-tracked plan/ledger directly through local " +
  "filesystem and git access the console's remote HTTP client does not have";

const REASON_LOCAL_PROCESS =
  "operator-shell-only: local host/process/service lifecycle (install, launchd unit generation, " +
  "git checkout maintenance) that the console's remote client cannot perform";

const REASON_RUNG_DISPATCH =
  "operator-shell-only: dispatches a PR-pipeline reconciliation rung via a local process spawn; " +
  "no console route triggers a sweep/fix rung run";

/** `{name -> reason}` for every name in `names`. A helper, not a hand-copied literal per verb, so
 *  the same reason text cannot drift between the verbs that share it. */
function reasons(names, reason) {
  return Object.fromEntries(names.map((name) => [name, reason]));
}

/** verb -> the stated cli-only reason (W1-T2926's rationale: `"operator-shell-only: needs a TTY
 *  for …"`, `"superseded by route …"`). Every key here is a verb the ratchet below tracks — an
 *  entry present here but ABSENT from {@link BASELINE_PATH} is a verb added to this table without
 *  recording it, and is refused for that reason alone, never for the reason text's content. */
export const CLI_ONLY = {
  "migration-preview": "operator-only pinned local Git catalogs and current ownership/PR evidence; remote console clients do not possess these local objects",
  "move-task": "operator-only pinned local Git catalogs in two repositories, plan-move branch pushes and plan pull requests in both; remote console clients do not possess these local objects",
  "pr-owner-recover": "operator-only, admin-authorized recovery of a stale host-local fix dispatch; it preserves the PR branch worktree and claim state and has no remote console mutation route",
  "pr-state": "host-local, ledger-first PR state read over the operator's ledger union, with one broker query for stale or missing fields; the remote console has no route for this host-local read",
  "rebuild-credit": "Verifies a merged PR in the checkout's repository before writing manual completion to the configured instance ledger from the operator shell.",
  "improvement-action": "daemon-owned internal worker: executes an already persisted improvement operation only after daemon ownership, repository identity and ordinary admission checks; console routes save requests rather than executing this worker",
  "review-replay": "Refreshes a checked-in sample in the caller's local git checkout from its complete retained ledger and seeded reviewer-health projection; the remote console cannot write that checkout.",
  "cash-reconcile": "Reads a manually staged Azure cost export and the local ledger to reconcile operator billing; the remote console cannot read either host-local input.",
  ...reasons(
    [
      "run-task",
      "review",
      "dep-review",
      "lint-plan",
      "plan-reconcile",
      // W1-T3562: the same class as `plan-reconcile` directly above it — it walks MULTIPLE enrolled
      // checkouts on the local filesystem and drives git in each, which the console's remote HTTP
      // client cannot do. Its `--apply` then goes through the ordinary gated PR path, so there is
      // nothing for a console route to trigger that a PR does not already carry.
      "feedback-reconcile",
      // W1-T3685: reads GitHub's pull-request queues DIRECTLY across every enrolled repo, which is
      // a different corpus from the console's board (that renders the fleet's TASK state out of
      // /v1/status, through the control gateway). A console route would either duplicate a surface
      // that already exists or put raw cross-repo GitHub reads behind the gateway, and neither is
      // this verb's job. NOTE FOR THE AUTHOR: if the intent is for an operator to read this in the
      // console rather than a terminal, a route is the better answer and this entry should go.
      "board",
      // W1-T4607: streams a host-local ledger window and an operator-scoped GitHub head read.
      // The console's task card remains its separate, cached read surface.
      "case-file",
      "proof-queue-audit",
      "preflight",
      "next-task-id",
      // W1-T12216: reads one host file on the operator's own host and prints where a hand filing goes there.
      "plan-destination",
      // W1-T5533: runs git worktree add and cp -al on the operator's own host filesystem for a HAND
      // build; the console's remote HTTP client cannot create a local checkout for its caller.
      "hand-worktree",
      // W1-T10257: clones files between two local checkouts on the operator's own volume; no console action.
      "worktree",
      // W1-T5859: pushes a git ref from the operator's own checkout for a HAND build; not a console action.
      "claim",
      "emissions",
      "receipt",
      // W1-T3800: replays a privacy-safe offline corpus from the local filesystem;
      // it is an operator calibration report, not a production console action.
      "risk-judge-eval",
      // W1-T12418: an operator calibration spend that replays the checked-in judge corpora
      // through one named model; offline, no console route reads or starts it.
      "judge-replay",
      "authority",
      "check-proof",
      "reap-branches",
      "ledger-compact",
      "ledger-grep",
      // Explicit host-local state inspection; never a remote console mutation surface.
      "inspect",
      // Phase 1 P1-04: rebuilds and swaps a host-local SQLite file and writes the kill-switch file on
      // the daemon host; the console reads the views it feeds, never the store itself.
      "read-model",
      // 2026-09-24 ruling: an operator report over the ledger union on the daemon host; the console
      // reads the same experiment through routing.decision on each worker.assignment row.
      "routing-ab",
      // W1-T12416: one paid shadow request to a decision model from the daemon host, with the cash
      // key in its environment; no gate, route or judge reads the row it writes.
      "decisions",
      // W1-T10858: reads the daemon host's ledger union and an Azure cost export file on that host; the
      // console sees its effect as the lead-eligibility lines of the bake-off proposal.
      "cash-reconcile",
      // W1-T5687: a progress verdict over the ledger union on the daemon host; capture-diagnostics writes a bundle under <state>/diagnostics/ (docker ps, docker logs), at most one per 15 min; it recycles nothing.
      "progress-watchdog",
      // 2026-10-11: the host watchdog's rung of the live-edit ladder over a checkout on that host; the
      // console sees its effect as the daemon's needs-human issue.
      "live-edits",
      // 2026-10-11: the host watchdog's own alarms, counted and spooled under the host's state dir; the
      // console sees them as the needs-human issue the daemon posts from the spool.
      "host-alert",
      // W1-T9874: reads the operator checkout's test tree and the committed placement map on the
      // operator's host; a builder's local query, not a console action.
      "test-place",
      // W1-T4627: an operator measurement that spawns a sealed grader on the daemon host; not a console action.
      "impossible-canary",
      // A held-out skill eval: spawns sealed paired attempts on the daemon host and writes its proposal registry there;
      // a spend the operator confirms per invocation, not a console action.
      "skill-eval",
      // A read-only procedure census over the ledger union on the daemon host; it writes nothing and routes nothing.
      "procedures",
      "benchmark-aa",
      "benchmark-paid-pilot",
      // W1-T4098: lints the operator's OWN Claude Code memory directory on the operator's machine —
      // not fleet state, and not reachable from the console's remote HTTP client.
      "memory-lint",
      "pr-owner",
      // W1-T3083: a terminal exit-code verb over one PR head's rollup, scripted from a shell; the console
      // reads the same rollup through its own cached board surface.
      "pr-checks",
      // W1-T16040: a read-only measurement joining the host ledger's ci_risk.scored rows with GitHub CI history.
      "ci-risk-readout",
      // W1-T16367: an opt-in, spend-confirmed paired experiment run from a shell against the host ledger; its
      // readout prints a paired table, and no arm touches a live pull request, so it has no console surface.
      "fix-lineage-replay",
      // W1-T4574: an operator snapshot joining a host-local ledger with GitHub history; its only
      // export is a reviewed candidate release file, never a live console read.
      "field-trials",
      "ci-failures",
      "census-membership",
      "caller-sweep",
      "ci-learning",
      "rule-efficacy",
      "coverage-improve",
      "verdict-calibration",
      "autonomy-rate",
      "replay-goldens",
      "check-acceptance",
      "retro",
      "correct",
      // W1-T4691: appends the operator-attributable dispatch.breaker_released ledger row directly
      // and best-effort closes the circuit-breaker escalation via local `gh` — the same class as
      // `correct` immediately above it. A console route is plausible follow-up work, not this task.
      "release",
      "triage",
      "ratify",
      "learnings",
      "bundle",
      "knowledge",
      "rule",
      "init",
      "project",
      "onboard",
    ],
    REASON_LOCAL_GIT_PLAN,
  ),
  ...reasons(
    [
      "daemon",
      "daemon-plist",
      // W1-T5114: the daemon's own off-loop gardener child; one pass, spawned per tick, never a console action.
      "garden",
      "deploy",
      "deploy-run",
      "deploy-plist",
      "install-checkout",
      "relay",
      "serve-plist",
      "down",
      "up",
      "sync",
      "doctor",
      "wipe-test",
      "digest-plist",
    ],
    REASON_LOCAL_PROCESS,
  ),
  ...reasons(["sweep", "fix"], REASON_RUNG_DISPATCH),
  // W1-T10279: the Mac read broker is an account-local helper on the operator's own machine.
  gh:
    "runs one gh read through the operator's own Mac account broker and prints gh's own output; " +
    "the console reads GitHub through core's transport on Azure, never through a Mac session's broker",
  "gh-broker":
    "serves, inspects or stops the per-account read broker on the operator's Mac (installed by " +
    "deploy/mac); there is no broker on the console's host to start or read",
  serve:
    "bootstraps the console server itself — there is no console route to start the process " +
    "that serves the console's own routes",
  escalate:
    "creates the escalation (opens a needs-human GitHub issue and, for MANUAL/HARD_STOP, fires " +
    "a real-time ping); the console can only act on one already raised (POST " +
    "/v1/escalation/mark-handled, /reply, /answer, GET /v1/escalation/confirm)",
  notify: "operator-shell-only: sends a local iMessage ping via osascript, a local-machine notification channel with no console equivalent",
  digest:
    "rolls up the ledger into a NEW daily digest message; GET /v1/inbox/digests only reads " +
    "digests already produced, it does not roll one up",
  ops: "operator-shell-only: polls GitHub code-scanning/Dependabot/secret-scanning alert APIs and writes local policy decisions; no console route ingests alerts",
  "alert-fix":
    "operator-shell-only: the alert-fix lane's act-vs-escalate policy decision runs against the " +
    "local alert queue `ops` populates; no console route triggers it",
  issues: "operator-shell-only: polls the GitHub issues API and writes into the local feedback inbox; no console route ingests issues",
  "inbox-bakeoff": "operator-shell-only: replays draft candidates through paid local worker spawns and writes the measurement ledger; no console route launches a spend-bearing bake-off",
  audit: "operator-shell-only: grades a written audit against a checked-in fixture and prints the diff; no console route runs a grading pass",
  away: "sets or shows local operator-presence state used to batch escalations; no console route reads or writes it",
  "repair-ladder":
    "operator-shell-only: prices the paid fallback rungs from the local host config and the daemon " +
    "environment (e.g. ANTHROPIC_API_KEY presence), which the console's remote client cannot read; " +
    "the ladder STATE itself already rides GET /v1/status and GET /v1/daemon-health (W1-T3718)",
  "triage-outcomes": "operator-shell-only: folds the local ledger union, which the console's remote client cannot read; read-only and routes nothing",
  mcp: "local stdio transport for the existing console routes and read-only CLI evidence; no console route starts a local MCP transport",
  "verify-human-sweep": "judges the parked verify:human backlog against the local ledger; no console route surfaces it",
  plan:
    "creates, clarifies or expands plan tasks by writing the git-tracked plan; GET /v1/plan/view " +
    "is READ-ONLY and does not cover this write action",
};

/** Every declared route reduced to its `"METHOD /path"` key, the same shape {@link ROUTE_MATCH}'s
 *  values use — so a lookup is one Set membership test. */
export function routeKeys(declaredRoutes) {
  return new Set(declaredRoutes.map((r) => `${r.method} ${r.path}`));
}

/**
 * Sort every verb name into exactly one bucket: `mapped` (a live route dispatches it),
 * `cliOnlyVerbs` (a stated reason covers it) or `unmapped` (neither — always a failure,
 * independent of the baseline below).
 */
export function classifyVerbs(verbNames, declaredRoutes, routeMatch = ROUTE_MATCH, cliOnly = CLI_ONLY) {
  const have = routeKeys(declaredRoutes);
  const mapped = [];
  const cliOnlyVerbs = [];
  const unmapped = [];
  for (const name of verbNames) {
    const routeKey = routeMatch[name];
    if (routeKey !== undefined && have.has(routeKey)) {
      mapped.push(name);
    } else if (Object.prototype.hasOwnProperty.call(cliOnly, name)) {
      cliOnlyVerbs.push(name);
    } else {
      unmapped.push(name);
    }
  }
  return { mapped: mapped.sort(), cliOnlyVerbs: cliOnlyVerbs.sort(), unmapped: unmapped.sort() };
}

/** The ratchet itself: `cliOnlyVerbs` (this run's CLI_ONLY membership) against the recorded
 *  `baselineVerbs`. `added` (grown past the recording) is the ONLY failure condition; `removed`
 *  (shrunk) is reported so the baseline can be lowered to lock the improvement in, same
 *  discipline as the retired contract-coverage ratchet's FELL branch (W1-T3174; retired by W1-T4583). */
export function ratchetVerdict(cliOnlyVerbs, baselineVerbs) {
  const baseline = new Set(baselineVerbs);
  const current = new Set(cliOnlyVerbs);
  const added = cliOnlyVerbs.filter((v) => !baseline.has(v)).sort();
  const removed = baselineVerbs.filter((v) => !current.has(v)).sort();
  return { ok: added.length === 0, added, removed };
}

export function formatReport({ verbNames, mapped, cliOnlyVerbs, unmapped, verdict, baselinePath }) {
  const out = [];
  out.push(
    `console-parity: ${verbNames.length} COMMANDS verb(s) — ${mapped.length} console-routed, ` +
      `${cliOnlyVerbs.length} cli-only (stated reason), ${unmapped.length} unmapped.`,
  );
  if (unmapped.length > 0) {
    out.push("");
    out.push("UNMAPPED — neither a console route nor a CLI_ONLY reason (add one, in scripts/console-parity-ratchet.mjs):");
    for (const v of unmapped) out.push(`  ${v}`);
  }
  if (verdict.added.length > 0) {
    out.push("");
    out.push(`ADDED to the cli-only set without recording it in ${baselinePath}:`);
    for (const v of verdict.added) out.push(`  ${v}`);
    out.push(`Add each to ${baselinePath}'s "uncoveredVerbs" in this same PR, or give it a console route instead.`);
  }
  if (verdict.removed.length > 0) {
    out.push("");
    out.push(`FELL — no longer cli-only, so ${baselinePath} can be lowered to lock the shrink in:`);
    for (const v of verdict.removed) out.push(`  ${v}`);
  }
  if (unmapped.length === 0 && verdict.added.length === 0) {
    out.push(verdict.removed.length > 0 ? "OK (with a recordable shrink above)." : "OK — unchanged.");
  }
  return out.join("\n");
}

// diff-cov: process-boundary -- the CLI shell. Every DECISION is a pure function tested above
// (classifyVerbs, ratchetVerdict, formatReport); what is left here is I/O and the one
// `process.exit` that is the gate's verdict, which a test cannot observe without spawning it.
function main() {
  const verbNames = COMMANDS.map((c) => c.name);
  const declaredRoutes = declaredConsoleRoutes();
  // A ZERO ON EITHER SIDE IS A BROKEN CENSUS, NOT A CLEAN SHEET — same discipline as
  // the retired contract-coverage ratchet (W1-T3174, retired by W1-T4583): if either extraction stops seeing its corpus, every verb
  // reads as cli-only-or-unmapped and the gate cannot tell that apart from a real clean sheet.
  if (verbNames.length === 0 || declaredRoutes.length === 0) {
    console.log(
      `console-parity: REFUSING — extraction returned ${verbNames.length} verb(s) and ${declaredRoutes.length} route(s). ` +
        "A zero on either side means the census stopped seeing its corpus, which reads as a clean sheet.",
    );
    process.exit(1);
  }
  const { mapped, cliOnlyVerbs, unmapped } = classifyVerbs(verbNames, declaredRoutes);
  const baselineDoc = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
  const verdict = ratchetVerdict(cliOnlyVerbs, baselineDoc.uncoveredVerbs);
  console.log(formatReport({ verbNames, mapped, cliOnlyVerbs, unmapped, verdict, baselinePath: BASELINE_PATH }));
  process.exit(unmapped.length === 0 && verdict.ok ? 0 : 1);
}

if (isMainModule(import.meta.url)) main();
