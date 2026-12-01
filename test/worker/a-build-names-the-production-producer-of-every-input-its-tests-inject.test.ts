import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { preopenGateLedgerFields, runPreopenGate, type GateRun } from "#src/lib/preopen-gate.js";
import {
  addedLinesFromDiff, auditCandidates, importersByModule, moduleSpecifierTail, isProducerLine, producerAudit, producerAuditLedgerField, scoreProducerAudits, PRODUCER_AUDIT_METHOD,
  type ProducerAudit,
} from "#src/lib/producer-audit.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// @census-reads: none — every tree it reads is an isolated fixture repository.

function write(dir: string, path: string, text: string) {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
}

/** A repo whose main holds one module, with a bare origin so `origin/main` resolves, and a build branch checked out. */
function build(t: TestContext) {
  const origin = gitRepo({ kind: "w11257-origin", bare: true });
  const repo = gitRepo({ kind: "w11257-build", seedCommit: false });
  t.after(() => { repo.cleanup(); origin.cleanup(); });
  write(repo.dir, "src/lib/widget.ts", "export interface WidgetOptions {\n  size: number;\n}\nexport const widget = (o: WidgetOptions) => o.size;\n");
  repo.git("add", "."); repo.git("commit", "--quiet", "-m", "base");
  repo.git("remote", "add", "origin", origin.dir);
  repo.git("push", "--quiet", "origin", "HEAD:refs/heads/main");
  repo.git("fetch", "--quiet", "origin");
  repo.git("checkout", "--quiet", "-b", "build");
  return repo;
}

const fixedClock = () => { let t = 1_000; return { now: () => (t += 5), date: () => new Date(t), iso: () => new Date(t).toISOString() } as never; };

test("W1-T11257 criterion 1: the audit names a test-injected optional input with no production producer, and the one a production line supplies", async (t) => {
  const repo = build(t);
  // Committed: a new optional field that only the test supplies (the #16412 shape).
  write(repo.dir, "src/lib/widget.ts", "export interface WidgetOptions {\n  size: number;\n  reviewLoad?: number;\n  onPhase?: (p: string) => void;\n}\nexport const widget = (o: WidgetOptions) => o.size + (o.reviewLoad ?? 0);\n");
  repo.git("add", "."); repo.git("commit", "--quiet", "-m", "add fields");
  // Uncommitted: a production caller supplies onPhase. Untracked: the test that injects both.
  write(repo.dir, "src/lib/caller.ts", "import { widget } from \"./widget.js\";\nexport const run = () => widget({ size: 1, onPhase: (p) => console.log(p) });\n");
  write(repo.dir, "test/widget.test.ts", "widget({ size: 1, reviewLoad: 3, onPhase: () => {} });\n");
  const audit = await producerAudit(repo.dir, { clock: fixedClock() });
  assert.equal(audit.audited, true, JSON.stringify(audit));
  assert.ok(audit.audited);
  assert.deepEqual(audit.inputs, [
    { name: "reviewLoad", declaredAt: "src/lib/widget.ts:3", producer: null },
    { name: "onPhase", declaredAt: "src/lib/widget.ts:4", producer: "src/lib/caller.ts:2" },
  ]);
  assert.equal(audit.method, PRODUCER_AUDIT_METHOD);
});

test("W1-T11257 criterion 1: an optional field no changed test names is not audited, and one no module imports has no producer", async (t) => {
  const repo = build(t);
  write(repo.dir, "src/lib/widget.ts", "export interface WidgetOptions {\n  size: number;\n  quiet?: boolean;\n  loud?: boolean;\n}\nexport const widget = (o: WidgetOptions) => o.size;\n");
  const none = await producerAudit(repo.dir);
  assert.deepEqual(none.audited && none.inputs, [], "no changed test names either field");
  // The real importer grep finds no file importing widget.js: git grep's exit 1 is an empty answer, not a failure.
  write(repo.dir, "test/widget.test.ts", "widget({ size: 1, loud: true });\n");
  const unimported = await producerAudit(repo.dir);
  assert.deepEqual(unimported.audited && unimported.inputs, [{ name: "loud", declaredAt: "src/lib/widget.ts:4", producer: null }], JSON.stringify(unimported));
});

test("W1-T11257 criterion 1: an unreadable change or a failed grep is unaudited with its reason, never clean", async (t) => {
  const repo = gitRepo({ kind: "w11257-no-origin" });
  t.after(() => repo.cleanup());
  const noBase = await producerAudit(repo.dir);
  assert.equal(noBase.audited, false);
  assert.match(!noBase.audited ? noBase.reason : "", /^the build's change is unreadable: /);

  const diff = "+++ b/src/lib/a.ts\n@@ -0,0 +1 @@\n+  x?: number;\n+++ b/test/a.test.ts\n@@ -0,0 +1 @@\n+f({ x: 1 });\n";
  const git = async (args: string[]) => {
    if (args[0] === "merge-base") return "abc\n";
    if (args[0] === "diff") return diff;
    if (args[0] === "ls-files") return "";
    throw Object.assign(new Error("fatal: grep broke\nmore"), { code: 128, stderr: "fatal: grep broke" });
  };
  const fail = (error: unknown) => async (): Promise<string> => { throw error; };
  const failed = await producerAudit("/nowhere", { git });
  assert.deepEqual(!failed.audited && failed.reason, "the producer grep failed: fatal: grep broke");
  // Exit 1 with no stderr is git grep's "no match": the input is audited and unproduced.
  const none = await producerAudit("/nowhere", { git: (a) => a[0] === "grep" ? fail(Object.assign(new Error("exit 1"), { status: 1, stderr: "" }))() : git(a) });
  assert.deepEqual(none.audited && none.inputs, [{ name: "x", declaredAt: "src/lib/a.ts:1", producer: null }]);
  // The importer grep (-o) failing is its own unaudited reason; a producer outside the declaring module's reach is not one.
  const firstGrep = (a: string[]) => a[0] === "grep" && !a.includes("-o") ? Promise.resolve("src/lib/a.ts:9:  f({ x: 1 });\nsrc/far.ts:3:  g({ x: 2 });\n") : git(a);
  const importerFailed = await producerAudit("/nowhere", { git: (a) => a.includes("-o") ? fail(new Error("fatal: importer"))() : firstGrep(a) });
  assert.deepEqual(!importerFailed.audited && importerFailed.reason, "the importer grep failed: fatal: importer");
  const reached = await producerAudit("/nowhere", { git: (a) => a.includes("-o") ? Promise.resolve("src/near.ts:/a.js\n:junk\n") : firstGrep(a) });
  assert.deepEqual(reached.audited && reached.inputs, [{ name: "x", declaredAt: "src/lib/a.ts:1", producer: "src/lib/a.ts:9" }]);
  const unreached = await producerAudit("/nowhere", { git: (a) => a.includes("-o") ? Promise.resolve("") : a[0] === "grep" ? Promise.resolve("src/far.ts:3:  g({ x: 2 });\n") : git(a) });
  assert.deepEqual(unreached.audited && unreached.inputs, [{ name: "x", declaredAt: "src/lib/a.ts:1", producer: null }]);
  // A throw that is not an Error still yields a reason.
  const odd = await producerAudit("/nowhere", { git: fail("boom") });
  assert.deepEqual(!odd.audited && odd.reason, "the build's change is unreadable: boom");
  const oddGrep = await producerAudit("/nowhere", { git: (a) => a[0] === "grep" ? fail("grep boom")() : git(a) });
  assert.deepEqual(!oddGrep.audited && oddGrep.reason, "the producer grep failed: grep boom");
});

test("W1-T11257 criterion 1: the diff reader and the write-shape classifier", () => {
  const files = addedLinesFromDiff([
    "diff --git a/src/x.ts b/src/x.ts", "--- a/src/x.ts", "+++ b/src/x.ts", "@@ -3,2 +3,3 @@", " keep", "-gone", "+  a?: string;", "+  readonly b?: number;",
    "--- a/src/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-x",
    "+++ b/test/x.test.ts", "@@ -0,0 +1,2 @@", "+f({ a: '1' })", "+g(b)",
    "+++ b/src/y.d.ts", "@@ -0,0 +1 @@", "+  c?: number;",
  ].join("\n"));
  assert.deepEqual(files.map((f) => [f.path, f.lines.map((l) => l.line)]), [["src/x.ts", [4, 5]], ["test/x.test.ts", [1, 2]], ["src/y.d.ts", [1]]]);
  assert.deepEqual(auditCandidates(files), [{ name: "a", declaredAt: "src/x.ts:4" }, { name: "b", declaredAt: "src/x.ts:5" }]);

  assert.equal(moduleSpecifierTail("src/lib/widget.ts:3"), "/widget.js");
  assert.equal(moduleSpecifierTail("src/lib/x.mts:1"), "/x.mjs");
  assert.deepEqual([...importersByModule("src/a.ts:/w.js\nsrc/b.ts:/w.js\nnocolon\n").get("/w.js")!], ["src/a.ts", "src/b.ts"]);

  const writes = ["f({ size: 1, onPhase: cb })", "  onPhase: cb,", "o.onPhase = cb;", "o[\"onPhase\"] = cb;", "row = { \"onPhase\": 1 }", "return { a, onPhase };", "  onPhase,"];
  for (const line of writes) assert.equal(isProducerLine(line, "onPhase"), true, line);
  const reads = ["  onPhase?: (p: string) => void;", "  onPhase: (p: string) => void;", "const { onPhase } = opts;", "if (o.onPhase === cb) x();",
    "const f = ({ onPhase }) => onPhase();", "function g({ onPhase }: Opts) {}", "x = ready ? onPhase : other;", "o.onPhase?.(p);", "  // onPhase: cb,", "import { onPhase, other } from \"./x.js\";", "export { onPhase };", "function h(onPhase: Cb) {}"];
  for (const line of reads) assert.equal(isProducerLine(line, "onPhase"), false, line);
  // A name is matched literally: `$` and a backslash are escaped, so neither widens the pattern.
  assert.equal(isProducerLine("o.$cb = f;", "$cb"), true);
  assert.equal(isProducerLine("o.xcb = f;", "$cb"), false);
  assert.equal(isProducerLine("o.a\\b = f;", "a\\b"), true);
});

const pass: GateRun = { exitCode: 0 };
const noPush = async () => ({ kind: "skipped" as const, reason: "no verdict store outside the daemon" });
const noProcfs = () => [];

test("W1-T11257 criterion 2: in shadow the audit rides the gate result and its row, and changes nothing a build sees", async () => {
  const audit: ProducerAudit = { audited: true, method: PRODUCER_AUDIT_METHOD, durationMs: 7, inputs: [
    { name: "reviewLoad", declaredAt: "src/lib/widget.ts:3", producer: null },
    { name: "onPhase", declaredAt: "src/lib/widget.ts:4", producer: "src/lib/caller.ts:2" },
  ] };
  const base = { runPushGate: noPush, scanProcfsWrites: noProcfs };
  const without = await runPreopenGate("/nowhere", { ...base, runGate: async () => pass });
  const withAudit = await runPreopenGate("/nowhere", { ...base, runGate: async () => pass, auditProducers: async () => audit });
  assert.equal(without.producerAudit, undefined, "an injected runner without an injected audit gets none");
  assert.equal(withAudit.kind, without.kind);
  const verdict = (r: typeof without) => ({ ...r, producerAudit: undefined, pushGate: undefined, durationMs: 0 });
  assert.deepEqual(verdict(withAudit), verdict(without));
  assert.deepEqual(preopenGateLedgerFields(withAudit).producer_audit, {
    audited: true, method: PRODUCER_AUDIT_METHOD, duration_ms: 7, inputs_audited: 2, unproduced: ["reviewLoad"],
    producers: { reviewLoad: null, onPhase: "src/lib/caller.ts:2" },
  });

  const failing = await runPreopenGate("/nowhere", { ...base, runGate: async () => ({ exitCode: 1, summary: { failedSteps: ["typecheck"] } }), auditProducers: async () => audit,
    scanProcfsWrites: () => ["test/a.test.ts:1  a procfs write"] });
  assert.equal(failing.kind, "fail");
  assert.deepEqual(failing.kind === "fail" && failing.failedSteps.length, 2, "the audit adds no step");
  assert.equal(failing.producerAudit, audit);

  const unmeasured = await runPreopenGate("/nowhere", { ...base, runGate: async () => ({ exitCode: 3 }), auditProducers: async () => audit });
  assert.equal(unmeasured.producerAudit, undefined, "a gate that measured nothing is not audited");

  const threw = await runPreopenGate("/nowhere", { ...base, runGate: async () => pass, auditProducers: async () => { throw new Error("kaboom"); } });
  assert.deepEqual(threw.producerAudit, { audited: false, method: PRODUCER_AUDIT_METHOD, durationMs: 0, reason: "the producer audit threw: kaboom" });
  assert.deepEqual(producerAuditLedgerField(threw.producerAudit!), { audited: false, method: PRODUCER_AUDIT_METHOD, duration_ms: 0, reason: "the producer audit threw: kaboom" });
  const threwOdd = await runPreopenGate("/nowhere", { ...base, runGate: async () => pass, auditProducers: async () => { throw "odd"; } });
  assert.deepEqual(!threwOdd.producerAudit?.audited && threwOdd.producerAudit?.reason, "the producer audit threw: odd");
});

test("W1-T11257 criterion 2: the score joins each audit to the same task's later no-producer findings", () => {
  const gate = (task: string, ts: string, unproduced: unknown) => ({ step: "implement.preopen_gate", task_id: task, ts, producer_audit: { audited: true, unproduced } });
  const finding = (task: string, ts: string, mechanism: unknown) => ({ step: "review.finding", task_id: task, ts, mechanism });
  const score = scoreProducerAudits([
    gate("A", "2026-12-01T10:00:00Z", ["reviewLoad", "spare"]),
    gate("B", "2026-12-01T10:00:00Z", []),
    { step: "implement.preopen_gate", task_id: "C", ts: "2026-12-01T10:00:00Z", producer_audit: { audited: false, reason: "x" } },
    gate("D", "2026-12-01T10:00:00Z", "not-a-list"),
    { step: "implement.preopen_gate", task_id: "E", ts: "2026-12-01T10:00:00Z" },
    finding("A", "2026-12-01T11:00:00Z", "reviewLoad is supplied only by fixtures"),
    finding("A", "2026-12-01T11:00:00Z", "a style nit"),
    finding("B", "2026-12-01T11:00:00Z", "setup_ms is never written in production"),
    finding("B", "2026-12-01T09:00:00Z", "only by the tests"),
    finding("C", "2026-12-01T11:00:00Z", "no production producer for x"),
    finding("A", "2026-12-01T11:00:00Z", 42),
    { step: "review.finding", task_id: "A", mechanism: "no production producer" },
  ]);
  assert.deepEqual(score, { audits: 3, hits: 1, misses: 1, unconfirmed: 1 });
  // A flagged name with a metacharacter only matches itself in a mechanism.
  const literal = scoreProducerAudits([gate("F", "2026-12-01T10:00:00Z", ["a.b"]), finding("F", "2026-12-01T11:00:00Z", "aXb is never written")]);
  assert.deepEqual(literal, { audits: 1, hits: 0, misses: 1, unconfirmed: 1 });
});
