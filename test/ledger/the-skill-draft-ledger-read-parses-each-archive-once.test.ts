/**
 * W1-T18436: the retro's skill draft pass reads the whole ledger union up to four times, and each read decompressed and
 * parsed every archive again. The archives' verdict rows are now stored, so a read opens only an archive that is new or
 * changed. What a read refuses is unchanged: a stored answer keeps its archive's torn rows, and a changed archive ends it.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { inboxFirstSeenPath } from "#src/lib/panel-graph.js";
import { expireUnansweredSkillDrafts, readSkillDraftVerdicts, skillDraftExpiryBound } from "#src/lib/skill-workshop.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-19T12:00:00.000Z");
const DRAFT = "skill-draft:old";
const MARKDOWN = "---\nname: proc\napplies-to: implement\n---\n\n## Procedure\n\n- Add a failing test first.\n";
type Row = Record<string, unknown>;
const answer = (id: string, ts: string, step = "ratify.approved"): Row => ({ ts, run_id: "PANEL-1", task_id: id, step, origin: "rmd-cli" });
const restored = (id: string, ts: string): Row => answer(id, ts, "panel.proposal_restored");

/** Two archives and a live file: p-a waited 3 days for its answer, p-b 7.5 days, and the draft has waited 18. */
function site(t: TestContext) {
  const stateDir = join(ownedFixtureDir(t, "t18436").dir, "state");
  mkdirSync(stateDir);
  const livePath = join(stateDir, "ledger.ndjson");
  const registryPath = join(stateDir, "inbox-proposals.json");
  const archive = (stamp: string, rows: Row[], tail = ""): string => {
    const path = join(stateDir, `ledger.${stamp}.ndjson.gz`);
    writeFileSync(path, gzipSync(rows.map((row) => `${JSON.stringify(row)}\n`).join("") + tail));
    return path;
  };
  writeFileSync(inboxFirstSeenPath(stateDir), JSON.stringify({ backfill: "2026-10-13T00:00:00.000Z",
    "p-a": "2026-10-20T00:00:00.000Z", "p-b": "2026-10-25T00:00:00.000Z", "p-c": "2026-10-26T00:00:00.000Z", [DRAFT]: "2026-11-01T12:00:00.000Z" }));
  writeFileSync(registryPath, JSON.stringify({ proposals: [{ id: DRAFT, summary: MARKDOWN, evidenceAnchors: [],
    skillFile: { name: "proc", markdown: MARKDOWN }, skillFileStagedAt: "2026-10-14T00:00:00.000Z" }] }));
  const first = archive("2026-10-24T00-00-00-000Z", [{ ts: "2026-10-22T00:00:00.000Z", step: "worker.activity", task_id: "W1-T1" }, answer("p-a", "2026-10-23T00:00:00.000Z")]);
  const second = archive("2026-11-02T00-00-00-000Z", [answer("p-b", "2026-11-01T12:00:00.000Z", "panel.proposal_declined")]);
  writeFileSync(livePath, `${JSON.stringify({ ts: "2026-11-03T00:00:00.000Z", step: "worker.activity", task_id: "W1-T2" })}\n`);
  return { stateDir, livePath, registryPath, archive, first, second };
}
type Site = ReturnType<typeof site>;

/** The archives a read opened, by name. */
function openedBy(t: TestContext, read: () => unknown): string[] {
  const opened: string[] = [];
  const real = realLedgerFs.readFileSync;
  const hook = t.mock.method(realLedgerFs, "readFileSync", (path: string) => {
    if (path.endsWith(".ndjson.gz")) opened.push(basename(path));
    return real(path);
  });
  read();
  hook.mock.restore();
  return opened;
}
const names = (...paths: string[]): string[] => paths.map((path) => basename(path));
const expire = (s: Site) => expireUnansweredSkillDrafts(s.registryPath, s.stateDir,
  (step, extra = {}, expectedLiveVersion) => appendLedger(s.livePath, { run_id: "RETRO-1", task_id: "RETRO", step, lane: "retro", ...extra }, { expectedLiveVersion }),
  fixedClock(NOW));

test("W1-T18436 criterion 1: a second read opens no archive the first one read, and answers the same", (t) => {
  const s = site(t);
  const answers: unknown[] = [];
  assert.deepEqual(openedBy(t, () => answers.push(skillDraftExpiryBound(s.stateDir))), names(s.first, s.second));
  assert.deepEqual(openedBy(t, () => answers.push(skillDraftExpiryBound(s.stateDir))), []);
  assert.deepEqual(answers, [{ bound: 7.5 * DAY, sample: 2 }, { bound: 7.5 * DAY, sample: 2 }]);
  // The rows, and their order, are those of a read that parses every archive.
  const whole = readLedgerUnionRecordsSync(s.stateDir, { step: ["ratify.approved", "panel.proposal_declined", "panel.proposal_restored"] }).rows;
  const verdicts = readSkillDraftVerdicts(s.stateDir);
  assert.ok(!("unmeasured" in verdicts));
  assert.deepEqual([[...verdicts.ratified], [...verdicts.declined.keys()]], [["p-a"], ["p-b"]]);
  assert.equal(whole.length, 2);
});

test("W1-T18436 criterion 1: one expiry pass, which reads twice, opens each archive once", (t) => {
  const s = site(t);
  assert.deepEqual(openedBy(t, () => assert.deepEqual(expire(s).expired, [DRAFT])), names(s.first, s.second));
  const torn = s.archive("2026-11-06T00-00-00-000Z", [], '{"ts":"2026-11-05T00:00:00.000Z","task_id":}\n');
  assert.deepEqual(openedBy(t, () => { expire(s); expire(s); }), names(torn), "an archive with a torn row is opened once too");
});

test("W1-T18436 criterion 2: a new archive, and one whose size or modification time changed, is read", (t) => {
  const s = site(t);
  skillDraftExpiryBound(s.stateDir);
  const third = s.archive("2026-11-06T00-00-00-000Z", [answer("p-c", "2026-11-05T00:00:00.000Z")]);
  let bound: unknown;
  assert.deepEqual(openedBy(t, () => { bound = skillDraftExpiryBound(s.stateDir); }), names(third), "only the new archive");
  assert.deepEqual(bound, { bound: 10 * DAY, sample: 3 });

  s.archive("2026-11-06T00-00-00-000Z", [answer("p-c", "2026-11-07T00:00:00.000Z"), restored("p-c", "2026-11-07T01:00:00.000Z")]);
  assert.deepEqual(openedBy(t, () => { bound = skillDraftExpiryBound(s.stateDir); }), names(third), "another size");
  assert.deepEqual(bound, { bound: 12 * DAY, sample: 3 });

  const { size } = statSync(s.second);
  utimesSync(s.second, new Date(NOW), new Date(NOW));
  assert.equal(statSync(s.second).size, size);
  assert.deepEqual(openedBy(t, () => skillDraftExpiryBound(s.stateDir)), names(s.second), "the same size and another modification time");
});

test("W1-T18436 criterion 3: the answer steps and the verdict steps are served from the same stored rows", (t) => {
  const s = site(t);
  s.archive("2026-11-06T00-00-00-000Z", [restored("p-b", "2026-11-05T00:00:00.000Z")]);
  skillDraftExpiryBound(s.stateDir); // reads the two answer steps
  let verdicts: ReturnType<typeof readSkillDraftVerdicts> | undefined;
  assert.deepEqual(openedBy(t, () => { verdicts = readSkillDraftVerdicts(s.stateDir); }), [], "the third step was stored by the read that did not ask for it");
  assert.ok(verdicts && !("unmeasured" in verdicts));
  assert.equal(verdicts.isDeclined("p-b"), undefined, "the archived restore is in the answer");
  assert.equal(verdicts.isRatified("p-a"), true);
});

test("W1-T18436 criterion 4: a torn archive row, an unread archive and an archive that changes during the read still refuse the expiry", async (t) => {
  const refused = (s: Site, reason: string) => {
    const registry = readFileSync(s.registryPath);
    const live = readFileSync(s.livePath);
    assert.deepEqual(expire(s), { expired: [], reason: `no skill draft expires: incomplete ledger union: ${reason}` });
    assert.deepEqual([readFileSync(s.registryPath), readFileSync(s.livePath)], [registry, live], "nothing was closed");
  };
  await t.test("a torn row, also when its archive answers from the store", (st) => {
    const s = site(st);
    // Whole-looking and without a step: only a parse of the line finds it.
    s.archive("2026-11-06T00-00-00-000Z", [], '{"ts":"2026-11-05T00:00:00.000Z","task_id":}\n');
    refused(s, "0 unread file(s), 1 torn row(s)");
    refused(s, "0 unread file(s), 1 torn row(s)");
  });
  await t.test("an unread archive, at every read", (st) => {
    const s = site(st);
    writeFileSync(join(s.stateDir, "ledger.2026-11-06T00-00-00-000Z.ndjson.gz"), "not gzip");
    refused(s, "1 unread file(s), 0 torn row(s)");
    refused(s, "1 unread file(s), 0 torn row(s)");
  });
  await t.test("an archive that changes after its stored rows were used", (st) => {
    const s = site(st);
    skillDraftExpiryBound(s.stateDir);
    const real = realLedgerFs.readFileSync;
    let changed = false;
    st.mock.method(realLedgerFs, "readFileSync", (path: string) => {
      if (path === s.livePath && !changed) {
        changed = true;
        s.archive("2026-11-02T00-00-00-000Z", [answer("p-b", "2026-11-01T12:00:00.000Z"), answer("p-c", "2026-11-15T00:00:00.000Z")]);
      }
      return real(path);
    });
    refused(s, "ledger archives changed during read");
    assert.equal(changed, true);
  });
});
