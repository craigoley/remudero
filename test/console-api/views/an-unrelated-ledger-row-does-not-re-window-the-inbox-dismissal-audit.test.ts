import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { refreshInboxClassification, type InboxRefreshMemo } from "#src/lib/inbox-view.js";
import { peekClassifiedInbox, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { readLedgerLines, type LedgerLines } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

// OBSERVED 2026-12-21 (RECON DE4 hash check): the slow lane rewrote the 12.8 MB inbox classification every ~74 s with
// only clock-derived fields changed. The dismissal audit's held window was keyed on the live ledger's stat stamp, which
// the daemon moves every few seconds, so each pass drew a new window and a new identity.

const T0 = Date.parse("2026-12-21T11:00:00.000Z");

function inboxWorld(t: { after: (fn: () => void) => void }): PanelGraphDeps {
  const dir = readModelFixtureDir(t, "rmd-inbox-window").dir;
  mkdirSync(join(dir, "state"), { recursive: true });
  mkdirSync(join(dir, "plan"), { recursive: true });
  writeFileSync(join(dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(dir, "state", "ledger.ndjson"), "");
  writeFileSync(join(dir, "state", "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: "ruling:p1", summary: "an operator ask", evidenceAnchors: [] }] }));
  return {
    root: dir, inboxRoot: dir, planPath: join(dir, "plan", "tasks.yaml"), ledgerPath: join(dir, "state", "ledger.ndjson"),
    inboxAuditScope: { instance: "core", repository: "craigoley/remudero" },
    github: { prView: () => null }, statusGithub: fakeGitHub(), ratify: { approve: () => undefined, reframe: () => undefined },
    inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true,
  } as PanelGraphDeps;
}

const appendRow = (deps: PanelGraphDeps, row: Record<string, unknown>): void =>
  appendFileSync(deps.ledgerPath, JSON.stringify({ ts: "2026-12-21T11:00:30.000Z", run_id: "run-1", task_id: "W1-T1", ...row }) + "\n");

const windowOf = (deps: PanelGraphDeps): unknown =>
  (JSON.parse(readFileSync(join(deps.inboxRoot, "state", "inbox-classification.json"), "utf8")) as { dismissalAudit: { window: unknown } }).dismissalAudit.window;

test("W1-T17627 criterion 1: an unrelated live-ledger row between two passes leaves the inbox classification unchanged and unwritten", async (t) => {
  const deps = inboxWorld(t);
  const memo: InboxRefreshMemo = {};
  const first = await refreshInboxClassification(deps, memo, fixedClock(T0));
  assert.deepEqual([first.changed, first.written], [true, true], "positive control: the first pass writes");
  const window = windowOf(deps);
  appendRow(deps, { step: "some.unrelated_step" });
  const second = await refreshInboxClassification(deps, memo, fixedClock(T0 + 66_000));
  assert.deepEqual([second.changed, second.written], [false, false], "a row the inbox does not read moves neither the dismissal window nor the identity");
  assert.deepEqual(windowOf(deps), window);
});

test("W1-T17627 criterion 2: invariant:a-dismissal-still-re-windows — a decline row between two passes draws a new dismissal window and writes", async (t) => {
  const deps = inboxWorld(t);
  const memo: InboxRefreshMemo = {};
  await refreshInboxClassification(deps, memo, fixedClock(T0));
  const window = windowOf(deps);
  appendRow(deps, { step: "panel.proposal_declined", proposal_id: "ruling:p1" });
  const second = await refreshInboxClassification(deps, memo, fixedClock(T0 + 66_000));
  assert.deepEqual([second.changed, second.written], [true, true]);
  assert.notDeepEqual(windowOf(deps), window, "a dismissal receipt is an input the audit reads, so its window moves");
});

test("W1-T20550 criterion 1: the Inbox refresh reads and parses only the appended suffix", async (t) => {
  const deps = inboxWorld(t);
  const memo: InboxRefreshMemo = {};
  const row = (n: number) => JSON.stringify({ step: "some.unrelated_step", inboxTailProbe: n, payload: "x".repeat(128) }) + "\n";
  const prefix = Array.from({ length: 4096 }, (_, n) => row(n)).join("");
  writeFileSync(deps.ledgerPath, prefix);
  const identity = fs.statSync(deps.ledgerPath);
  let bytes = 0, parsed = 0;
  const realRead = fs.readSync;
  const realWhole = fs.readFileSync;
  const realParse = JSON.parse;
  const reads = t.mock.method(fs, "readSync", (...args: Parameters<typeof realRead>) => {
    const count = Reflect.apply(realRead, fs, args) as number;
    const stat = fs.fstatSync(args[0]);
    if (stat.dev === identity.dev && stat.ino === identity.ino) bytes += count;
    return count;
  });
  const whole = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof realWhole>) => {
    const content = Reflect.apply(realWhole, fs, args) as string | Buffer;
    if (args[0] === deps.ledgerPath) bytes += Buffer.byteLength(content);
    return content;
  });
  const parses = t.mock.method(JSON, "parse", (...args: Parameters<typeof realParse>) => {
    if (typeof args[0] === "string" && args[0].includes('"inboxTailProbe":')) parsed++;
    return Reflect.apply(realParse, JSON, args);
  });
  syncBuiltinESMExports();
  try {
    await refreshInboxClassification(deps, memo, fixedClock(T0));
    assert.ok(bytes >= Buffer.byteLength(prefix), "positive control: the cold refresh reads the populated ledger");
    assert.equal(parsed, 4096, "positive control: the cold refresh parses every row");
    bytes = parsed = 0;
    const suffix = row(4096);
    appendFileSync(deps.ledgerPath, suffix);
    await refreshInboxClassification(deps, memo, fixedClock(T0 + 66_000));
    assert.equal(peekClassifiedInbox(deps)!.ledgerLines.length, 4097);
    assert.equal(parsed, 1, "the prefix is never parsed again");
    assert.ok(bytes >= Buffer.byteLength(suffix), "the append was actually read");
    assert.ok(bytes <= Buffer.byteLength(suffix) + 128, `only suffix bytes and bounded identity checks are read: ${bytes}`);
  } finally {
    reads.mock.restore();
    whole.mock.restore();
    parses.mock.restore();
    syncBuiltinESMExports();
  }
});

test("W1-T20550 criterion 2: the Inbox ledger snapshot agrees with a fresh read across file changes", async (t) => {
  t.mock.method(console, "error", () => {});
  const deps = inboxWorld(t);
  const memo: InboxRefreshMemo = {};
  const snapshots: Array<{ lines: LedgerLines; rows: unknown[]; torn: number; present: boolean }> = [];
  const row = (n: number) => JSON.stringify({ step: "some.unrelated_step", n });
  let pass = 0;
  const same = async (label: string): Promise<LedgerLines> => {
    await refreshInboxClassification(deps, memo, fixedClock(T0 + pass++ * 66_000));
    const got = peekClassifiedInbox(deps)!.ledgerLines;
    // An explicit filesystem forces a fresh parse even if another reader has established a shared tail.
    const want = readLedgerLines(deps.ledgerPath, { existsSync: fs.existsSync, readFileSync: path => readFileSync(path, "utf8") });
    assert.deepEqual([...got], [...want], `${label}: ordered rows`);
    assert.deepEqual([got.torn, got.present], [want.torn, want.present], `${label}: metadata`);
    assert.equal(Object.keys(got).includes("torn") || Object.keys(got).includes("present"), false);
    for (const held of snapshots) {
      assert.deepEqual([...held.lines], held.rows, `${label}: earlier rows stay stable`);
      assert.deepEqual([held.lines.torn, held.lines.present], [held.torn, held.present], `${label}: earlier metadata stays stable`);
    }
    snapshots.push({ lines: got, rows: structuredClone([...got]), torn: got.torn, present: got.present });
    return got;
  };
  writeFileSync(deps.ledgerPath, row(0) + "\n\n{broken\n" + row(1));
  const first = await same("untimed rows, a torn complete line and a valid unterminated row");
  await same("unchanged unterminated row");
  appendFileSync(deps.ledgerPath, "\n" + row(2) + "\n");
  const appended = await same("a valid trailing row gets its newline and another row");
  assert.equal(appended[0], first[0], "the incremental snapshot retains already parsed rows");
  assert.equal(appended[1], first[1], "a valid unterminated row is reused when its newline arrives");
  appendFileSync(deps.ledgerPath, '{"step":"some.unrelated_step","n":');
  const unfinished = await same("a malformed trailing fragment counts as torn for this snapshot");
  assert.equal(unfinished.torn, 2);
  await same("an unchanged fragment does not accumulate torn counts");
  appendFileSync(deps.ledgerPath, "3}");
  assert.equal((await same("the writer completes the fragment without a newline")).torn, 1);
  appendFileSync(deps.ledgerPath, "\n{another broken\n");
  await same("the completed row and another malformed complete line");

  const next = deps.ledgerPath + ".next";
  writeFileSync(next, row(4) + "\n");
  renameSync(next, deps.ledgerPath);
  await same("replacement forgets the old file and its torn count");
  writeFileSync(deps.ledgerPath, row(5) + "\n" + row(6) + "\n");
  await same("rewrite in place");
  writeFileSync(deps.ledgerPath, row(7) + "\n");
  await same("truncation");
  rmSync(deps.ledgerPath);
  await same("disappearance");
  writeFileSync(deps.ledgerPath, row(8) + "\n");
  await same("reappearance");
  writeFileSync(deps.ledgerPath, "");
  await same("present empty ledger");
  const originalPath = deps.ledgerPath;
  deps.ledgerPath += ".other";
  writeFileSync(deps.ledgerPath, row(9) + "\n");
  await same("the same classifier changes ledger paths");
  deps.ledgerPath = originalPath;
  await same("switching back starts from the current live file");
});
