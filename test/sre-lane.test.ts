// test/sre-lane.test.ts — W1-T4385: the SRE gardener runs in its own lightweight lane.
//
// Acceptance (plan/tasks.d/W1-T4385-*.yaml):
//   - a fingerprint with open feedback or an open task is never filed twice
//   - an incident names the merged pull requests that touched its in-app frames
//   - incident filing is paced by the fleet's own merge rate
//   - the daemon starts the SRE lane among its gardens (grep: startSreLane( in src/run-task.ts)

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { stringify } from "yaml";
import { waitingAlarmIds } from "#src/lib/auto-triage.js";
import { INVARIANT_INCIDENT_KIND, INVARIANT_INCIDENT_SOURCE, INVARIANT_TEMPLATE_IDS } from "#src/lib/incident-invariants.js";
import { listFeedback } from "../src/lib/feedback.js";
import { overlayQueuedFeedbackEntries } from "../src/lib/feedback-landing.js";
import {
  INCIDENT_TEMPLATE_CATALOG,
  incidentTemplateCatalogProblems,
  incidentTemplateFingerprint,
  laneOwnedIncidentTemplateId,
  renderIncidentPublication,
  resolveIncidentTemplate,
} from "../src/lib/incident-templates.js";
import {
  admitTemplatedEvents,
  aggregateIncidents,
  daemonSreLaneInput,
  fingerprintAlreadyOpen,
  incidentEventFromLedgerRow,
  incidentFeedbackOrigin,
  mergedPrsSince,
  readSreLaneStore,
  runSreLanePass,
  sreLaneRoom,
  sreLaneStorePath,
  sreLaneTemplateRefusalsPath,
  startSreLane,
  suspectPullRequests,
  worstOpenIncident,
  type IncidentLedgerEvent,
  type MergedPrFiles,
  type SreLaneInput,
} from "../src/lib/sre-lane.js";

function tmpRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-sre-lane-"));
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);

function event(fingerprint: string, atIso: string, extra: Partial<IncidentLedgerEvent> = {}): IncidentLedgerEvent {
  return {
    fingerprint,
    ts: Date.parse(atIso),
    // W1-T13131: an eligible event names a catalog template declared for its kind.
    kind: "http_5xx",
    templateId: "service.internal-error",
    name: "TypeError",
    message: "boom",
    instance: "core",
    ...extra,
  };
}

function baseDeps(root: string, overrides: Partial<SreLaneInput> = {}): SreLaneInput {
  return {
    stateDir: join(root, "state"),
    root,
    readEvents: () => [],
    hasOpenTask: () => false,
    framesFor: () => [],
    mergedPrsSince: () => [],
    mergedLastDay: () => 10,
    log: () => {},
    ...overrides,
  };
}

test("a fingerprint with open feedback or an open task is never filed twice", async () => {
  // Part 1: an ordinary pass files the worst incident, and its own feedback entry then blocks a
  // second pass from filing it again — the same aggregate re-read, nothing else changed.
  const root = tmpRoot();
  const events = [event(FP_A, "2026-09-23T10:00:00.000Z"), event(FP_A, "2026-09-23T10:05:00.000Z"), event(FP_A, "2026-09-23T10:10:00.000Z")];
  const deps = baseDeps(root, { readEvents: () => events });

  const first = await runSreLanePass(deps);
  assert.equal(first.filed, FP_A);
  const entries = listFeedback(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].origin, incidentFeedbackOrigin(FP_A));

  const second = await runSreLanePass(deps);
  assert.equal(second.filed, undefined, "the same fingerprint's own open feedback must never be filed twice");

  // Part 2: a fingerprint with no feedback entry at all is still refused when an open plan task
  // already covers it — the plan-side half of the same guard.
  const root2 = tmpRoot();
  const deps2 = baseDeps(root2, { readEvents: () => events, hasOpenTask: () => true });
  const pass = await runSreLanePass(deps2);
  assert.equal(pass.filed, undefined, "an open task must block filing even with no feedback entry yet");
  assert.equal(listFeedback(root2).length, 0);

  // The pure predicate underneath both halves, directly.
  assert.equal(fingerprintAlreadyOpen(FP_A, new Set([incidentFeedbackOrigin(FP_A)]), () => false), true);
  assert.equal(fingerprintAlreadyOpen(FP_A, new Set(), () => true), true);
  assert.equal(fingerprintAlreadyOpen(FP_A, new Set(), () => false), false);
});

test("an incident names the merged pull requests that touched its in-app frames", async () => {
  const mergedPrs: MergedPrFiles[] = [
    { url: "https://github.com/o/r/pull/101", files: ["src/lib/sre-lane.ts"] },
    { url: "https://github.com/o/r/pull/102", files: ["docs/unrelated.md"] },
  ];
  const named = suspectPullRequests(mergedPrs, ["src/lib/sre-lane.ts"]);
  assert.deepEqual(named, ["https://github.com/o/r/pull/101"]);
  assert.deepEqual(suspectPullRequests(mergedPrs, ["src/lib/nowhere.ts"]), []);
  assert.deepEqual(suspectPullRequests(mergedPrs, []), []);

  // End to end: the filed feedback's own raw text names exactly the PR that touched the incident's
  // in-app frame, never the unrelated one.
  const root = tmpRoot();
  const events = [event(FP_A, "2026-09-23T10:00:00.000Z")];
  const deps = baseDeps(root, {
    readEvents: () => events,
    framesFor: () => [{ file: "src/lib/sre-lane.ts", fn: "runSreLanePass" }],
    mergedPrsSince: () => mergedPrs,
  });
  const pass = await runSreLanePass(deps);
  assert.equal(pass.filed, FP_A);
  const raw = listFeedback(root)[0].raw;
  assert.ok(raw.includes("https://github.com/o/r/pull/101"), "raw must name the suspect PR");
  assert.ok(!raw.includes("https://github.com/o/r/pull/102"), "raw must not name the unrelated PR");
});

test("incident filing is paced by the fleet's own merge rate", async () => {
  assert.equal(sreLaneRoom(0, 0), 0);
  assert.equal(sreLaneRoom(3, 1), 2);
  assert.equal(sreLaneRoom(1, 5), 0);

  // A quiet fleet (nothing merged in the last day) never files, no matter how bad the incident.
  const root = tmpRoot();
  const events = [event(FP_A, "2026-09-23T10:00:00.000Z"), event(FP_A, "2026-09-23T10:01:00.000Z")];
  const quiet = baseDeps(root, { readEvents: () => events, mergedLastDay: () => 0 });
  assert.equal((await runSreLanePass(quiet)).filed, undefined);
  assert.equal(listFeedback(root).length, 0);

  // A fleet merging exactly one PR a day files exactly one incident, then stops even though a
  // second, distinct fingerprint is still open and unfiled.
  const root2 = tmpRoot();
  const twoFingerprints = [event(FP_A, "2026-09-23T10:00:00.000Z"), event(FP_B, "2026-09-23T09:00:00.000Z")];
  const pacedDeps = baseDeps(root2, { readEvents: () => twoFingerprints, mergedLastDay: () => 1 });
  const filedFirst = await runSreLanePass(pacedDeps);
  assert.equal(filedFirst.room, 0);
  assert.ok(filedFirst.filed === FP_A || filedFirst.filed === FP_B);
  const secondPass = await runSreLanePass(pacedDeps);
  assert.equal(secondPass.filed, undefined, "the day's pace is spent; the other fingerprint waits");
  assert.equal(listFeedback(root2).length, 1);
});

test("aggregateIncidents and worstOpenIncident rank by burn rate and skip open work", () => {
  const events = [
    event(FP_A, "2026-09-23T10:00:00.000Z"),
    event(FP_A, "2026-09-23T10:05:00.000Z"),
    event(FP_A, "2026-09-23T10:10:00.000Z"),
    event(FP_B, "2026-09-23T09:00:00.000Z"),
  ];
  const evidence = aggregateIncidents(events);
  const fpA = evidence.find((e) => e.fingerprint === FP_A)!;
  assert.equal(fpA.count, 3);
  assert.ok(fpA.burnPerHour > (evidence.find((e) => e.fingerprint === FP_B)!.burnPerHour));

  const worst = worstOpenIncident(evidence, (fp) => fp === FP_A);
  assert.equal(worst?.fingerprint, FP_B, "the burning-but-already-open fingerprint is skipped");
});

test("a ledger row missing a field, or carrying an unparseable ts, is skipped rather than read", () => {
  const row = { fingerprint: FP_A, kind: "exception", name: "TypeError", ts: "2026-09-23T10:00:00.000Z" };
  assert.deepEqual(incidentEventFromLedgerRow(row, "core"), {
    fingerprint: FP_A, ts: Date.parse(row.ts), kind: "exception", name: "TypeError",
    message: undefined, route: undefined, sha: undefined, instance: "core",
  });
  const full = incidentEventFromLedgerRow({ ...row, message: "boom", route: "/api", sha: "abc123" }, "core");
  assert.equal(full?.message, "boom");
  assert.equal(full?.route, "/api");
  assert.equal(full?.sha, "abc123");
  assert.equal(incidentEventFromLedgerRow({ ...row, fingerprint: undefined }, "core"), undefined);
  assert.equal(incidentEventFromLedgerRow({ ...row, ts: "not a date" }, "core"), undefined);
});

test("mergedPrsSince names each PR merged since the deploy sha, and nothing when git cannot answer", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    return "\0sha1\u0001feat: one (#101)\n\nsrc/a.ts\nsrc/b.ts\n\0sha2\u0001a torn subject with no number\n\nsrc/c.ts\n";
  };
  assert.deepEqual(await mergedPrsSince("/repo", "o", "r", "dep1", run), [
    { url: "https://github.com/o/r/pull/101", files: ["src/a.ts", "src/b.ts"] },
  ]);
  assert.equal(calls[0][3], "dep1..origin/main");
  assert.equal(calls.length, 1, "a subject with no PR number names no suspect, never a guessed one");

  calls.length = 0;
  await mergedPrsSince("/repo", "o", "r", undefined, run);
  assert.ok(calls[0].includes("--since=24 hours ago"), "no deploy sha reads the last 24 hours");

  // The real git, in a directory that is no repository: the read fails and names no suspects.
  assert.deepEqual(await mergedPrsSince(tmpRoot(), "o", "r", "dep1"), []);
});

test("an unreadable SRE lane store restarts empty", () => {
  const root = tmpRoot();
  const stateDir = join(root, "state");
  assert.deepEqual(readSreLaneStore(stateDir), {});
  writeFileSync(sreLaneStorePath(stateDir), "{ torn");
  assert.deepEqual(readSreLaneStore(stateDir), {});
  writeFileSync(sreLaneStorePath(stateDir), "null");
  assert.deepEqual(readSreLaneStore(stateDir), {});
});

test("a failing SRE lane pass is logged, never thrown out of the timer", async () => {
  const root = tmpRoot();
  const logged: Array<[string, Record<string, unknown> | undefined]> = [];
  const lane = startSreLane(baseDeps(root, {
    readEvents: () => { throw new Error("ledger unreadable"); },
    log: (step, extra) => { logged.push([step, extra]); },
  }))(60_000);
  await lane.settled();
  lane.stop();
  assert.deepEqual(logged, [["sre_lane.failed", { error: "ledger unreadable" }]]);
});

test("the daemon's SRE lane reads only the INCIDENT rows of this instance's own ledger", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "ledger.jsonl");
  const incident = {
    task_id: "INCIDENT", step: "incident.event", fingerprint: FP_A, template_id: "service.internal-error", kind: "http_5xx",
    name: "TypeError", message: "boom", sha: "dep1",
  };
  writeFileSync(ledgerPath, [
    { ...incident, ts: "2026-09-23T10:00:00.000Z" },
    { ...incident, step: "incident.sampled", ts: "2026-09-23T10:05:00.000Z" },
    { ...incident, fingerprint: undefined, ts: "2026-09-23T10:06:00.000Z" },
    { ...incident, task_id: "W1-T1", fingerprint: FP_B, ts: "2026-09-23T10:07:00.000Z" },
    { ...incident, step: "run.start", fingerprint: FP_B, ts: "2026-09-23T10:08:00.000Z" },
    { ...incident, step: "run.start", fingerprint: FP_B, ts: "2026-09-23T10:09:00.000Z" },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  // FP_B's three non-incident rows would outburn FP_A's two if they were read.
  const logged: string[] = [];
  const input = {
    stateDir: join(root, "state"), root, ledgerPath, owner: "o", repo: "r",
    mergedLastDay: () => 1, log: (step: string) => { logged.push(step); },
  };

  const lane = startSreLane(await daemonSreLaneInput(input))(60_000);
  await lane.settled();
  lane.stop();
  // W1-T9615: the daemon input stages the filing in its state root's landing queue (here `root`), not the checkout.
  assert.equal(listFeedback(root).length, 0, "the daemon's filing waits in the landing queue, not the checkout");
  const entries = overlayQueuedFeedbackEntries(listFeedback(root), root);
  assert.deepEqual(entries.map((e) => e.origin), [incidentFeedbackOrigin(FP_A)], "only the INCIDENT rows count");
  assert.ok(entries[0].raw.includes("Count: 2"), "both incident steps are read, the torn row is not");
  // W1-T13131: the body is the template's literal and the named safe fields, never the ledgered message or name.
  assert.ok(entries[0].raw.includes("Message template: internal_error"));
  assert.ok(!entries[0].raw.includes("boom") && !entries[0].raw.includes("TypeError"), "no ledgered free text is published");
  assert.deepEqual(logged, ["sre_lane.filed"]);
});

test("W1-T13131: the template gate's unreadable memory, pruning and contested identity", async () => {
  const root = tmpRoot();
  const stateDir = join(root, "state");
  const legacy = (atIso: string) => event(FP_B, atIso, { templateId: undefined });
  const logged: Array<[string, Record<string, unknown> | undefined]> = [];
  const log = (step: string, extra?: Record<string, unknown>) => { logged.push([step, extra]); };

  // An unreadable memory is logged with its reason and counts nothing, so a torn store never re-counts an input.
  writeFileSync(sreLaneTemplateRefusalsPath(stateDir), "{ torn");
  const torn = admitTemplatedEvents([legacy("2026-09-23T10:00:00.000Z")], { stateDir, nowMs: Date.parse("2026-09-23T11:00:00.000Z"), log });
  assert.equal(torn.newlyCounted, 0);
  assert.deepEqual(torn.refused, { missing: 1, malformed: 0, unknown: 0, mismatched: 0 });
  assert.equal(logged.length, 1);
  assert.equal(logged[0][0], "sre_lane.template_refusals_unread");
  assert.match(String(logged[0][1]?.error), /JSON/);

  // A remembered refusal older than every read window is pruned on the next write; a non-number entry is dropped.
  writeFileSync(sreLaneTemplateRefusalsPath(stateDir), JSON.stringify({ counted: { old: Date.parse("2026-09-01T00:00:00.000Z"), bad: "x" } }));
  const fresh = admitTemplatedEvents([legacy("2026-09-23T10:00:00.000Z")], { stateDir, nowMs: Date.parse("2026-09-23T11:00:00.000Z"), log });
  assert.equal(fresh.newlyCounted, 1);
  const memory = JSON.parse(readFileSync(sreLaneTemplateRefusalsPath(stateDir), "utf8")) as { counted: Record<string, number> };
  assert.deepEqual(Object.values(memory.counted), [Date.parse("2026-09-23T10:00:00.000Z")], "only the fresh refusal is kept");

  // A fingerprint two templates claim is contested: every one of its events is refused, and a valid sibling still passes.
  const contested = admitTemplatedEvents([
    event(FP_A, "2026-09-23T10:00:00.000Z"),
    event(FP_A, "2026-09-23T10:01:00.000Z", { templateId: "board.status-unavailable" }),
    event("c".repeat(64), "2026-09-23T10:02:00.000Z"),
    event("not-hex", "2026-09-23T10:03:00.000Z"),
  ], { stateDir, nowMs: Date.parse("2026-09-23T11:00:00.000Z"), log });
  assert.deepEqual(contested.events.map((e) => e.fingerprint), ["c".repeat(64)]);
  assert.deepEqual(contested.refused, { missing: 0, malformed: 1, unknown: 0, mismatched: 2 });
  assert.deepEqual([...contested.admitted.keys()], ["c".repeat(64)]);
});

test("W1-T13131: a counting pass reports the ledger's own refusal rows by step, as counts only", () => {
  const stateDir = join(tmpRoot(), "state");
  const rows = [
    { step: "incident.refused", reason: "missing", source: "gateway", kind: "http_5xx", message: "must never be carried" },
    { step: "incident.refused", reason: "unknown", source: "gateway", kind: "http_5xx" },
    { step: "incident.refused_sampled", reason: "missing", source: "gateway", kind: "http_5xx" },
    { step: "sre_lane.template_refused", refused: 1 },
    { step: "sre_lane.template_refusals_unread", error: "torn" },
    { step: "incident.event", fingerprint: FP_A },
  ];
  const logged: Array<[string, Record<string, unknown> | undefined]> = [];
  const log = (step: string, extra?: Record<string, unknown>) => { logged.push([step, extra]); };
  const nowMs = Date.parse("2026-09-23T11:00:00.000Z");
  admitTemplatedEvents([event(FP_B, "2026-09-23T10:00:00.000Z", { templateId: undefined })], { stateDir, nowMs, log, readRefusalRows: () => rows });
  assert.deepEqual(logged[0][1]?.ledgered, { ingestRefused: 2, ingestSampledWindows: 1, laneCountedPasses: 1, laneMemoryUnread: 1 });
  assert.ok(!JSON.stringify(logged).includes("must never be carried"), "no refusal row's payload leaves the reader");
});

test("W1-T13131: the catalog, resolver and publication policies refuse what they do not declare", () => {
  const internal = INCIDENT_TEMPLATE_CATALOG.find((t) => t.id === "service.internal-error")!;
  assert.deepEqual(resolveIncidentTemplate({ templateId: null, kind: "http_5xx" }), { ok: false, reason: "missing" });
  assert.deepEqual(resolveIncidentTemplate({ templateId: "x".repeat(129), kind: "http_5xx" }), { ok: false, reason: "malformed" });
  assert.deepEqual(resolveIncidentTemplate({ templateId: internal.id, kind: "http_5xx", source: "console" }), { ok: false, reason: "mismatched" });
  assert.equal(resolveIncidentTemplate({ templateId: internal.id, kind: "http_5xx", source: "daemon" }).ok, true);
  assert.equal(laneOwnedIncidentTemplateId("gateway", "flow"), undefined, "only this lane's own producers are bound by kind");
  assert.equal(laneOwnedIncidentTemplateId("sre-lane", "toString"), undefined, "an inherited key binds nothing");
  assert.equal(laneOwnedIncidentTemplateId("sre-lane", "intervention"), "sre-lane.intervention");

  assert.deepEqual(incidentTemplateCatalogProblems([
    { ...internal, id: "Bad Id" },
    { ...internal, id: "p.literal", literal: "a {b}", placeholders: [] },
    { ...internal, id: "p.kinds", kinds: [] },
    internal,
    internal,
  ]), ["Bad Id: malformed id", "p.literal: placeholders do not match the literal", "p.kinds: declares no kind or source",
    "service.internal-error: declared twice"]);

  const facts = {
    fingerprint: FP_A, template: internal, kind: "latency", sources: ["console", "gateway"], count: Number.NaN, firstSeenMs: 0, lastSeenMs: 0,
    burnPerHour: Number.POSITIVE_INFINITY, deployShas: ["main", "abcdef1"], suspectPrs: ["https://github.com/o/r/pull/1", "http://x/pull/2"],
  };
  const body = renderIncidentPublication(facts);
  assert.ok(body.startsWith(`Incident ${FP_A.slice(0, 12)}: withheld template service.internal-error`), "an undeclared kind is withheld");
  assert.ok(body.includes("Source(s): gateway\n") && body.includes("Count: 0, burn: 0.00/hr") && body.includes("Deploy sha(s): abcdef1\n"));
  assert.ok(body.includes("https://github.com/o/r/pull/1") && !body.includes("http://x/pull/2"));
  assert.ok(renderIncidentPublication({ ...facts, sources: ["console"], suspectPrs: [] }).includes("Source(s): withheld"));
  assert.throws(() => renderIncidentPublication({ ...facts, fingerprint: "not-hex" }), /not publishable/);
});

test("W1-T20429: every alarm rule's published report is read as an alarm, and a report of a single event is not", () => {
  const at = "2026-12-31T19:00:00.000Z", root = tmpRoot();
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  const file = (id: string, text: string) =>
    writeFileSync(join(root, "plan", "feedback", `${id}.yaml`), stringify({ id, ts: at, status: "new", raw_text: text }));
  const published = (templateId: string, kind: string, source: string) => {
    const resolved = resolveIncidentTemplate({ templateId, kind, source });
    assert.ok(resolved.ok, templateId);
    return renderIncidentPublication({ template: resolved.template, fingerprint: incidentTemplateFingerprint(resolved.template, kind), kind,
      sources: [source], firstSeenMs: Date.parse(at), lastSeenMs: Date.parse(at), count: 1, burnPerHour: 1, deployShas: [], suspectPrs: [] });
  };
  const rules = Object.keys(INVARIANT_TEMPLATE_IDS);
  assert.ok(rules.length > 10);
  for (const rule of rules) {
    file(`incident-${rule}`, published(INVARIANT_TEMPLATE_IDS[rule]!, INVARIANT_INCIDENT_KIND, INVARIANT_INCIDENT_SOURCE));
  }
  file("incident-single", "Incident 0123: report template sre-lane.intervention\nClassification: sre-lane.intervention");
  file("fb-1797000000000-abcdef", "Classification: invariant.quoted-by-an-operator");
  assert.deepEqual([...waitingAlarmIds(root)].sort(), rules.map((rule) => `incident-${rule}`).sort());
});
