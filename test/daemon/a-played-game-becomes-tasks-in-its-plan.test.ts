import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deflateRawSync } from "node:zlib";
import { daemonDrainedQueueDeps } from "#src/cli/commands/daemon.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { copyPlayReportIntoLane, PLAY_CHECK_MS, PLAY_LOOK_MS, playNoteText, playReportIntake, type PlayReport } from "#src/lib/play-reports.js";
import { PRODUCT_NOTE_TEXT_BYTES, PRODUCT_NOTES_PROGRESS_FILE, productNotesPlanner, readProductNotes, saveProductNote } from "#src/lib/product-notes.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = { owner: "craigoley", name: "arcade" };
const PICTURE = Buffer.from([0xff, 0xd8, 0x00, 0x80, 0xfe]);

function session(over: Partial<PlayReport["sessions"][number]> = {}): PlayReport["sessions"][number] {
  return { name: "phone, touch", outcome: "finished the round with 90 points", finished: true, facts: { score: 90 }, crashes: [], consoleErrors: [],
    failedRequests: [], frames: { smoothnessIsReal: false, medianMs: 16.7, p95Ms: 17 }, ...over };
}
const reportOf = (...sessions: PlayReport["sessions"]): PlayReport =>
  ({ version: 1, game: "Arcade", commit: "a".repeat(40), playedAt: "2026-12-24T15:00:00Z", sessions });

/** A zip as GitHub serves an artifact, one member per entry. */
function zipOf(files: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const body = deflateRawSync(Buffer.from(content)), bytes = Buffer.from(name);
    const local = Buffer.alloc(30), entry = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(body.length, 18); local.writeUInt16LE(bytes.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(8, 10); entry.writeUInt32LE(body.length, 20); entry.writeUInt16LE(bytes.length, 28);
    entry.writeUInt32LE(at, 42);
    locals.push(local, bytes, body); central.push(entry, bytes);
    at += 30 + bytes.length + body.length;
  }
  const end = Buffer.alloc(22), directory = Buffer.concat(central);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, directory, end]);
}

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "play-reports").dir, stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  let nowMs = Date.now();
  const clock: Clock = { ...fixedClock(0), now: () => nowMs, iso: () => new Date(nowMs).toISOString() };
  const plays: Array<{ id: number; report: unknown; branch?: string; fork?: boolean; expired?: boolean; files?: Record<string, string | Buffer> }> = [];
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const asked: string[] = [], started: string[][] = [];
  const options = {
    repository, stateDir, clock,
    readJson: async (args: string[]) => {
      asked.push(args[1]!);
      return { artifacts: plays.map(({ id, branch = "main", fork = false, expired = false }) => ({ id, name: "play-report", expired,
        created_at: "2026-12-24T15:00:00Z", workflow_run: { head_branch: branch, repository_id: 1, head_repository_id: fork ? 2 : 1 } })) };
    },
    readZip: async (args: string[]) => {
      const play = plays.find(({ id }) => args[1]!.includes(`/artifacts/${id}/`))!;
      return zipOf(play.files ?? { "report.json": JSON.stringify(play.report), "sessions/phone.json": "{}", "phone-1-start.jpg": PICTURE });
    },
    startPlay: async (args: string[]) => { started.push(args); },
    log: (step: string, extra: Record<string, unknown>) => { rows.push({ step, ...extra }); },
  };
  return { root, stateDir, clock, plays, rows, asked, started, options, intake: playReportIntake(options),
    notes: () => readProductNotes(stateDir), pass: (ms: number) => { nowMs += ms; },
    answer: () => writeFileSync(join(stateDir, PRODUCT_NOTES_PROGRESS_FILE), JSON.stringify({ version: 1,
      notes: Object.fromEntries(readProductNotes(stateDir).map(({ id }) => [id, { failures: 0, outcome: { state: "covered", detail: "CLEAR" } }])) })) };
}

test("W1-T18667 a play of the game's main becomes one note with its pictures, and only once", async (t) => {
  const f = fixture(t);
  assert.equal(await f.intake(), undefined, "a repository that never played asks for no wake");
  f.plays.push({ id: 7, report: reportOf(session()) }, { id: 8, report: reportOf(session()), branch: "claude/x" },
    { id: 9, report: reportOf(session()), fork: true }, { id: 10, report: reportOf(session()), expired: true });
  await f.intake();
  assert.deepEqual([f.asked.length, f.notes().length], [1, 0], "GitHub is not asked again before the next check");
  f.pass(PLAY_CHECK_MS);
  const lookedAt = f.clock.now();
  assert.equal(await f.intake(), lookedAt + PLAY_LOOK_MS);
  assert.deepEqual(f.notes().map(({ playReport }) => playReport), ["play-7"], "a branch, a fork and an expired play are never read");
  assert.match(f.notes()[0]!.text, /played Arcade at commit aaaaaaaaa\.\nphone, touch: finished the round with 90 points\n- score: 90\n- frame times are not real here/);
  assert.deepEqual(readdirSync(join(f.stateDir, "play-reports", "play-7")).sort(), ["phone-1-start.jpg", "report.json"]);
  assert.deepEqual(readFileSync(join(f.stateDir, "play-reports", "play-7", "phone-1-start.jpg")), PICTURE, "a picture keeps every byte");
  f.pass(PLAY_CHECK_MS);
  assert.equal(await f.intake(), lookedAt + PLAY_LOOK_MS);
  assert.equal(f.notes().length, 1);
});

test("W1-T18667 a game that plays well is looked at once a week, and a broken one at once", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  const next = async (id: number, report: PlayReport) => { f.plays.push({ id, report }); f.pass(PLAY_CHECK_MS); await f.intake(); return f.notes().length; };
  f.plays.push({ id: 2, report: reportOf(session({ finished: false })) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  assert.equal(f.notes().length, 1, "the first look has no answer yet, so its pictures stay");
  assert.ok(existsSync(join(f.stateDir, "play-reports", "play-1")));
  f.answer();
  assert.equal(await next(3, reportOf(session())), 1, "a good play inside the week is read and not looked at");
  assert.equal(await next(4, reportOf(session({ crashes: ["boom"] }))), 2);
  assert.deepEqual(readdirSync(join(f.stateDir, "play-reports")), ["play-4"]);
  f.answer();
  assert.equal(await next(5, reportOf()), 3, "a play in which nobody opened the game is broken");
  f.answer();
  f.pass(PLAY_LOOK_MS);
  assert.equal(await next(6, reportOf(session())), 4);
  assert.deepEqual(f.started, []);
});

test("W1-T18667 a look that is due with no new play asks GitHub for one", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  f.answer();
  f.pass(PLAY_LOOK_MS);
  assert.equal(await f.intake(), f.clock.now() + PLAY_CHECK_MS, "the next wake is never in the past");
  assert.deepEqual(f.started, [["api", "-X", "POST", "repos/craigoley/arcade/actions/workflows/play.yml/dispatches", "-f", "ref=main"]]);
  assert.equal(f.rows.at(-1)!.step, "play_report.play_started");
});

test("W1-T18667 a play that cannot be read is on the ledger, stops nothing and is asked for again", async (t) => {
  const f = fixture(t);
  const failures: Array<[Record<string, string | Buffer>, RegExp]> = [
    [{ "a.jpg": PICTURE }, /holds no report\.json/], [{ "report.json": "{}" }, /invalid/i],
    [{ "report.json": JSON.stringify(reportOf(session())), "a.png": Buffer.alloc(33 * 1024 * 1024) }, /too large/],
  ];
  for (const [n, [files, reason]] of failures.entries()) {
    f.plays.splice(0, 1, { id: n + 1, report: undefined, files });
    await f.intake();
    assert.equal(f.rows.at(-1)!.step, "play_report.read_failed");
    assert.match(String(f.rows.at(-1)!.error), reason);
    f.pass(PLAY_CHECK_MS);
  }
  writeFileSync(join(f.stateDir, "play-reports.json"), "torn");
  saveProductNote(f.stateDir, { text: "another text", submissionKey: "play-9", playReport: "play-9" }, f.clock);
  f.answer();
  f.plays.splice(0, 1, { id: 9, report: reportOf(session()) });
  await f.intake();
  assert.deepEqual(f.rows.slice(-2).map(({ step }) => step), ["play_report.state_unreadable", "play_report.read_failed"]);
  assert.match(String(f.rows.at(-1)!.error), /already noted with another text/);
});

test("W1-T18667 a play is looked at alone, after what a person asked, and the owner's choices stay theirs", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 7, report: reportOf(session()) });
  await f.intake();
  f.pass(1000);
  const asked = saveProductNote(f.stateDir, { text: "The start button is hard to find.", submissionKey: "submission-1" }, f.clock);
  const calls: string[] = [];
  const plan = productNotesPlanner({ repository, stateDir: f.stateDir, checkout: f.root, ledgerPath: join(f.stateDir, "ledger.ndjson"), clock: f.clock,
    prState: () => "open", gateway: { async productPlan({ brief }) { calls.push(brief); return { outcome: "queued" }; } } });
  const tick = { admissionHold: () => undefined, inPlan: () => false, isMerged: () => false, openPrTitles: ["#4 In\nprogress"] };
  assert.deepEqual((await plan(tick)).notes, asked.state === "saved" ? [asked.note.id] : []);
  assert.doesNotMatch(calls[0]!, /The fleet played/);

  writeFileSync(join(f.stateDir, PRODUCT_NOTES_PROGRESS_FILE), JSON.stringify({ version: 1,
    notes: asked.state === "saved" ? { [asked.note.id]: { failures: 0, outcome: { state: "covered", detail: "done" } } } : {} }));
  const play = f.notes().find(({ playReport }) => playReport !== undefined)!;
  assert.deepEqual((await plan(tick)).notes, [play.id]);
  assert.match(calls[1]!, /folder play-7\/ in this worktree/);
  assert.match(calls[1]!, /Never add a task that changes the rules, the scoring, the look/);
  assert.match(calls[1]!, /- #4 In progress/);
  assert.match(calls[1]!, new RegExp(`Play note ${play.id}`));

  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "seed"), "x"); repo.git("add", "-A"); repo.git("commit", "--quiet", "-m", "chore: seed");
  const git = async (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(await copyPlayReportIntoLane(f.stateDir, calls[0]!, repo.dir, git), undefined, "a person's note brings no pictures");
  assert.equal(await copyPlayReportIntoLane(f.stateDir, "play-99", repo.dir, git), undefined, "pictures that are gone are no error");
  assert.equal(await copyPlayReportIntoLane(f.stateDir, calls[1]!, repo.dir, git), join(repo.dir, "play-7"));
  assert.deepEqual(readFileSync(join(repo.dir, "play-7", "phone-1-start.jpg")), PICTURE);
  assert.equal(await git(repo.dir, ["status", "--porcelain", "--untracked-files=all"]), "", "the pictures never reach a pull request");
  writeFileSync(join(f.stateDir, "play-reports", "play-8"), "a file");
  await assert.rejects(copyPlayReportIntoLane(f.stateDir, "play-8", repo.dir, git), /ENOTDIR/);
});

test("W1-T18667 the note names every error, says when frame times are real, and fits a plan run's brief", () => {
  const text = playNoteText(reportOf(session({ crashes: ["boom\0"], consoleErrors: ["red"], failedRequests: ["404 /x"], frames: { smoothnessIsReal: true, medianMs: 8, p95Ms: 12 } })));
  assert.match(text, /- uncaught error: boom\n- console error: red\n- failed request: 404 \/x\n- frames: 8 ms median, 12 ms at 95%$/);
  assert.match(playNoteText(reportOf()), /No player got as far as opening the game/);
  assert.ok(Buffer.byteLength(playNoteText(reportOf(session({ crashes: ["é".repeat(9000)] })))) <= PRODUCT_NOTE_TEXT_BYTES);
});

test("W1-T18667 a managed game's daemon reads its plays before it plans, and wakes for the next look", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 7, report: reportOf(session()) });
  const engine = join(f.root, "engine"), ledgerPath = join(f.stateDir, "ledger.ndjson");
  mkdirSync(join(engine, ".remudero"), { recursive: true });
  writeFileSync(join(engine, ".remudero", "managed-repos.json"), JSON.stringify({ version: 1, repos: ["craigoley/arcade"] }));
  const handle = { async productPlan() { return { outcome: "queued" }; }, inFlight: () => false } as never;
  const { log: _log, ...plays } = f.options;
  const { planProductNotes } = daemonDrainedQueueDeps({ target: { owner: "craigoley", repo: "arcade", isSelf: false }, explicitPlan: false, engineRoot: engine,
    root: f.root, checkout: join(f.root, "checkout"), ledgerPath, operatorUserIds: () => [], gateway: handle, expandGateway: () => handle, prState: () => "open", plays });
  const tick = { admissionHold: () => undefined, inPlan: () => false, isMerged: () => false };
  const noted = await planProductNotes!(tick);
  assert.deepEqual(noted.notes, f.notes().map(({ id }) => id));
  assert.equal(f.notes()[0]!.playReport, "play-7");
  assert.match(readFileSync(ledgerPath, "utf8"), /"step":"play_report\.noted"/);
  f.answer();
  const idle = await planProductNotes!(tick);
  assert.deepEqual([idle.outcome, idle.dueAtMs], ["none", f.clock.now() + PLAY_LOOK_MS]);
});
