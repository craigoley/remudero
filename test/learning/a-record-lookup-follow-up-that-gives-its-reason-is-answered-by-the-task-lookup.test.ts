import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFollowups } from "#src/lib/worker.js";
import { mineFollowups, routeFollowupsToRegistry, type LedgerRecord } from "#src/lib/retro.js";
import type { Proposal } from "#src/lib/inbox.js";

// W1-T15703 stops a follow-up that only asks where a task's record is from becoming a task. Its word allowlist
// read the whole text, and real asks end in a reason: "..., because the supplied path is absent from this
// checkout." It caught none of the 71 record follow-ups filed from runs of 2026-12-05 to 2026-12-15. PR #22547 is
// one of them built: its worker cannot read the ops catalog, so it reported that an existing record was absent.

/** Route texts as production does: a worker's report, the report parser, the retro miner, then the router. */
function route(texts: string[]): Map<string, string> {
  const entries = parseFollowups(["## Follow-ups", "", ...texts.map((text) => `research: ${text}`)].join("\n"));
  assert.equal(entries?.length, texts.length, "every follow-up survives the report parser");
  const record: LedgerRecord = { run_id: "W1-T17151-fixture", ts: "2026-12-16T00:00:00Z", task_id: "W1-T15000", step: "report.followups", entries };
  const harvest = mineFollowups([record]);
  assert.equal(harvest.candidates.length, texts.length);
  let state: Proposal[] = [];
  const outcomes = routeFollowupsToRegistry(harvest, {
    registryPath: "/nonexistent/registry.json",
    updateRegistry: (_path: string, update: (current: Proposal[]) => Proposal[] | null) => {
      const next = update(state);
      if (next !== null) state = next;
      return next;
    },
  });
  assert.equal(state.length, outcomes.filter((o) => o.routed).length, "the registry holds exactly the routed asks");
  return new Map(outcomes.map((o) => [o.candidate.text, o.routed ? "routed" : o.arm]));
}

// Verbatim from the fleet's ledger, typographic apostrophes included.
const REAL_LOOKUPS = [
  "Locate W1-T13590’s task record, because the supplied path is absent from this checkout.",
  "Locate the authoritative W1-T14362 record, because the supplied path is absent from this checkout.",
  "Locate W1-T13819’s authoritative task record, because the supplied path and matching tracked filename are absent.",
  "Locate W1-T15293’s authoritative task record, because neither supplied nor conventional checkout path contains it.",
  "Locate W1-T15719’s task record, because its advertised path and matching filename are absent from this checkout.",
  "Locate the authoritative W1-T16099 task record before implementation, because its acceptance criteria were unavailable in this checkout.",
  "locate the W1-T16175 task record, since the path given in the brief is absent from this checkout and the acceptance criteria are unconfirmed.",
];

test("W1-T17151 criterion 1: a record lookup that gives its reason is answered by the task lookup and never becomes a proposal", () => {
  const arms = route(REAL_LOOKUPS);
  for (const text of REAL_LOOKUPS) assert.equal(arms.get(text), "record-lookup", text);
  const hyphen = "Locate W1‑T13722’s task record, because its contract is absent from the supplied checkout.";
  assert.equal(route([hyphen]).get(hyphen), "record-lookup", "a non-breaking hyphen in the id reads as a hyphen");
});

test("W1-T17151 criterion 2: an ask with a second action in its request, its reason or its next sentence still becomes a proposal", () => {
  const stillWork = [
    // Verbatim from the ledger: each asks for more than where the record is.
    "Locate W1-T14560’s authoritative record and reconcile it with W1-T13057, because this checkout already contains the matching incident and mitigation.",
    "Recover W1-T14272’s task record and inspect #9286’s discussion, because local history establishes provenance but not intent.",
    "Locate the authoritative W1-T14257 record and failing-run evidence, because neither was available in this checkout.",
    // The second action hides behind the reason.
    "Locate W1-T13590’s task record, because the supplied path is absent, so rebuild it from the claims.",
    "Locate W1-T13590’s task record, because the supplied path is absent and repair the dispatcher.",
    "Locate W1-T13590’s task record, because the supplied path is absent; fix the path in the brief.",
    "Locate W1-T13590’s task record, because the supplied path is absent. Fix the dispatcher that supplied it.",
    "Locate W1-T13590’s task record, since the path is absent, then correct the brief.",
    "Locate W1-T13590’s task record because the supplied path is absent so rebuild it from the claims.",
    "Locate W1-T13590’s task record because the supplied path is absent then correct the brief.",
    // A complete sentence after the reason is additional work, whatever its grammatical opener.
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout. The dispatcher needs fixing.",
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout. This should be fixed in the dispatcher.",
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout. It needs repairing.",
    // Dash and bracket asides can carry a second action without a recognized conjunction.
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout (also repair the dispatcher).",
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout while the dispatcher still needs repairing.",
    // Review follow-up on PR #22585: a second sentence with its own subject, and a dash, name work too.
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout. The dispatcher that supplied it needs a fix.",
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout — fix the dispatcher that supplied it.",
    "Locate W1-T13590’s task record, because the supplied path is absent from this checkout - plan the repair.",
    "Locate W1-T13590’s task record, because the supplied path is absent (the brief must be corrected).",
    "Locate W1-T13590’s task record, because the supplied path is absent and its brief should be rebuilt.",
    "Locate W1-T13590’s task record, because the supplied path is absent. No test covers that path.",
    "Locate W1-T13590’s task record, because the supplied path is absent and file it under this plan.",
    "Locate W1-T13590’s task record, because the supplied path is absent — file it under this plan.",
    "Locate W1-T13590’s task record — file it under this plan.",
    "Locate W1-T13590’s task record (test its proof).",
    // Verbatim from the ledger: the reason says what the record is needed for.
    "Locate the W1-T16076 task record, because its supplied path is absent and its criteria are needed before measuring the population.",
    // Review follow-up on PR #22074: the sentence end was dropped, so the second sentence read as nouns.
    "Locate the W1-T13459 task record. Test its acceptance proof.",
    // No record is asked for; the reason alone mentions one.
    "Locate the dispatcher's path code, because W1-T13590’s record is absent from this checkout.",
    "Locate W1-T13590’s tests, because its record is absent from this checkout.",
  ];
  const twin = "Locate W1-T13590’s task record, because the supplied path is absent.";
  const arms = route([...stillWork, twin]);
  for (const text of stillWork) assert.equal(arms.get(text), "routed", text);
  assert.equal(arms.get(twin), "record-lookup", "the twin with no second action is a lookup, so the arm runs here");
});
