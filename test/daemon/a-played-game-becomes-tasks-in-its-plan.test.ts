import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deflateRawSync } from "node:zlib";
import { daemonDrainedQueueDeps } from "#src/cli/commands/daemon.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { copyPlayReportIntoLane, PLAY_CHECK_MS, PLAY_LOOK_MS, playNoteText, playReportIntake, type PlayReport } from "#src/lib/play-reports.js";
import { PRODUCT_NOTE_TEXT_BYTES, PRODUCT_NOTES_PROGRESS_FILE, earlierPlayNotes, playNoteBrief, productNotesPlanner, readProductNotes, saveProductNote } from "#src/lib/product-notes.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = { owner: "craigoley", name: "arcade" };
const PICTURE = Buffer.from([0xff, 0xd8, 0x00, 0x80, 0xfe]);
/** A play's workflow run has this id added to its artifact's id. */
const RUN = 1000;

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
  /** What GitHub answers to a compare of the played commit with main: nothing has merged until a test says so. */
  const later: { value: unknown } = { value: { ahead_by: 0, commits: [], files: [] } };
  /** The files each later commit changed, by the letter its sha repeats. GitHub does not answer for any other commit. */
  const changed: Record<string, string[]> = {};
  const options = {
    repository, stateDir, clock,
    readJson: async (args: string[]) => {
      const path = args[1]!;
      asked.push(path);
      const artifact = ({ id, expired = false }: { id: number; expired?: boolean }) => ({ id, name: "play-report", expired });
      if (path.includes("/compare/")) {
        if (later.value instanceof Error) throw later.value;
        return later.value;
      }
      const sha = /\/commits\/([0-9a-f]{40})$/.exec(path)?.[1];
      if (sha) {
        const files = changed[sha[0]!];
        if (files === undefined) throw new Error("HTTP 503");
        return { files: files.map((filename) => ({ filename })) };
      }
      // The runs of the play workflow, newest first, as GitHub filters them by branch and cuts them to a page.
      if (path.includes("/actions/workflows/play.yml/runs?")) {
        const query = new URLSearchParams(path.split("?")[1]);
        return { workflow_runs: plays.filter(({ branch = "main" }) => branch === query.get("branch")).sort((a, b) => b.id - a.id)
          .slice(0, Number(query.get("per_page"))).map(({ id, branch = "main", fork = false }) => ({ id: RUN + id, head_branch: branch,
            repository: { id: 1 }, head_repository: { id: fork ? 2 : 1 } })) };
      }
      const run = /\/actions\/runs\/(\d+)\/artifacts\?name=play-report$/.exec(path);
      if (run) return { artifacts: plays.filter(({ id }) => RUN + id === Number(run[1])).map(artifact) };
      // The old reader's question: the newest artifacts of every branch, one page of them.
      return { artifacts: plays.sort((a, b) => b.id - a.id).slice(0, 30).map((play) => ({ ...artifact(play), created_at: "2026-12-24T15:00:00Z",
        workflow_run: { head_branch: play.branch ?? "main", repository_id: 1, head_repository_id: play.fork ? 2 : 1 } })) };
    },
    readZip: async (args: string[]) => {
      const play = plays.find(({ id }) => args[1]!.includes(`/artifacts/${id}/`))!;
      return zipOf(play.files ?? { "report.json": JSON.stringify(play.report), "sessions/phone.json": "{}", "phone-1-start.jpg": PICTURE });
    },
    startPlay: async (args: string[]) => { started.push(args); },
    log: (step: string, extra: Record<string, unknown>) => { rows.push({ step, ...extra }); },
  };
  const outcomes = (byNote: Record<string, unknown>) => writeFileSync(join(stateDir, PRODUCT_NOTES_PROGRESS_FILE), JSON.stringify({ version: 1,
    notes: Object.fromEntries(Object.entries(byNote).map(([id, outcome]) => [id, { failures: 0, outcome }])) }));
  return { root, stateDir, clock, plays, rows, asked, started, later, changed, outcomes, options, intake: playReportIntake(options),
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
  assert.match(f.notes()[0]!.text, /played Arcade at commit aaaaaaaaa\.\nNothing has merged since this play\.\nphone, touch: finished the round with 90 points\n- score: 90\n- frame times are not real here/);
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
  assert.match(calls[1]!, /Never add a task that costs money, collects data about players, needs an account or changes how a shared leaderboard scores/);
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

const PR_URL = "https://github.com/craigoley/arcade/pull/5";
const planned = (tasks: string[], built: boolean) => ({ state: "planned", prUrl: PR_URL, tasks, inPlan: true, built, checkedAt: "2026-12-24T16:00:00.000Z" });
const stateOf = (stateDir: string) => JSON.parse(readFileSync(join(stateDir, "play-reports.json"), "utf8")) as { followUp?: { of: number; seen: number } };
const playerNote = (f: ReturnType<typeof fixture>, text: string, key: string) => saveProductNote(f.stateDir, { text, submissionKey: key, playReport: key }, f.clock);

test("W1-T18694 a game is played again once every task of its last look has merged", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  const [look] = f.notes();
  assert.equal(look!.playReport, "play-1");
  f.outcomes({ [look!.id]: planned(["W1-T1", "W1-T2"], true) });
  f.pass(PLAY_CHECK_MS);
  assert.equal(await f.intake(), f.clock.now() + PLAY_CHECK_MS, "the follow-up play is waited for at each check, not a week");
  assert.deepEqual(f.started, [["api", "-X", "POST", "repos/craigoley/arcade/actions/workflows/play.yml/dispatches", "-f", "ref=main"]]);
  assert.deepEqual(f.rows.at(-1), { step: "play_report.play_started", repo: "craigoley/arcade", follows: "play-1" });
  assert.deepEqual([stateOf(f.stateDir).followUp?.of, stateOf(f.stateDir).followUp?.seen], [1, 1], "the newest play it saw is recorded");

  f.pass(PLAY_CHECK_MS);
  await f.intake();
  assert.deepEqual([f.started.length, f.notes().length], [1, 1], "no newer play yet: nothing is looked at, nothing is started twice");

  f.plays.push({ id: 2, report: reportOf(session()) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  assert.deepEqual(f.notes().map(({ playReport }) => playReport), ["play-1", "play-2"], "the first newer play is looked at inside the week");
  assert.equal(f.rows.filter(({ step }) => step === "play_report.noted").at(-1)!.follows, "play-1");
});

test("W1-T18694 a look is followed up once and only when its tasks have merged", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  const look = f.notes()[0]!.id;
  const check = async () => { f.pass(PLAY_CHECK_MS); return f.intake(); };

  f.outcomes({ [look]: planned(["W1-T1", "W1-T2"], false) });
  assert.equal(await check(), f.clock.now() + PLAY_CHECK_MS, "tasks being built are asked about again at the next check");
  f.outcomes({ [look]: { state: "covered", detail: "CLEAR" } });
  await check();
  f.outcomes({ [look]: { state: "closed", prUrl: PR_URL } });
  await check();
  f.outcomes({ [look]: planned([], false) });
  await check();
  assert.deepEqual(f.started, [], "a look with an open task, with no task or closed without a merge is not followed up");

  f.outcomes({ [look]: planned(["W1-T1"], true) });
  await check();
  await check();
  await check();
  assert.equal(f.started.length, 1, "one follow-up for the look, however often it is asked");

  // The follow-up look is a look too: its own merged tasks are followed up once more.
  f.plays.push({ id: 2, report: reportOf(session()) });
  await check();
  const second = f.notes().find(({ playReport }) => playReport === "play-2")!;
  f.outcomes({ [look]: planned(["W1-T1"], true), [second.id]: planned(["W1-T9"], true) });
  await check();
  await check();
  assert.deepEqual([f.started.length, f.rows.filter(({ step }) => step === "play_report.play_started").map(({ follows }) => follows)], [2, ["play-1", "play-2"]]);
});

test("W1-T18694 an unreadable note of the last look is on the ledger and stops nothing", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  writeFileSync(join(f.stateDir, "product-notes", "note-0123456789abcdef.json"), "torn");
  f.pass(1000);
  const lookedAt = Date.parse(JSON.parse(readFileSync(join(f.stateDir, "play-reports.json"), "utf8")).look.at);
  assert.equal(await f.intake(), lookedAt + PLAY_LOOK_MS, "the clock alone brings the next look");
  assert.equal(f.rows.at(-1)!.step, "play_report.read_failed");
  assert.match(String(f.rows.at(-1)!.error), /JSON|Unexpected/);
});

test("W1-T18694 the brief lists earlier looks with their tasks, their state and the reason", async (t) => {
  const f = fixture(t);
  const noted = ["play-1", "play-2", "play-3", "play-4"].map((id, n) => { f.pass(1000); return playerNote(f, `look ${n}`, id); });
  const [built, open, closed, none] = noted.map((saved) => (saved.state === "conflict" ? undefined : saved.note.id)!);
  const reason = "The picture shows the board in full.\nNothing is hidden, so there is no fault to fix.";
  f.outcomes({ [built!]: planned(["W1-T1"], true), [open!]: planned(["W1-T2", "W1-T3"], false),
    [closed!]: { state: "closed", prUrl: PR_URL }, [none!]: { state: "covered", detail: reason } });
  f.pass(1000);
  playerNote(f, "the newest look", "play-5");
  const calls: string[] = [];
  const plan = productNotesPlanner({ repository, stateDir: f.stateDir, checkout: f.root, ledgerPath: join(f.stateDir, "ledger.ndjson"), clock: f.clock,
    prState: () => "open", gateway: { async productPlan({ brief }) { calls.push(brief); return { outcome: "queued" }; } } });
  await plan({ admissionHold: () => undefined, inPlan: () => true, isMerged: () => false });
  const brief = calls[0]!;
  assert.match(brief, /Earlier looks at this game, newest first/);
  const at = (needle: RegExp) => brief.search(needle);
  assert.ok(at(/- play-4, .*: no task\. The reason, in full:\n    The picture shows the board in full\.\n    Nothing is hidden, so there is no fault to fix\./) > 0, "the whole reason");
  assert.ok(at(/- play-3, .*: no task, closed without a merge \(https:\/\/github\.com\/craigoley\/arcade\/pull\/5\)\./) > at(/- play-4,/), "newest first");
  assert.match(brief, /- play-2, .*: tasks W1-T2, W1-T3, still open/);
  assert.ok(at(/- play-1, .*: tasks W1-T1, built \(all merged\)\./) > at(/- play-2,/));
  assert.doesNotMatch(brief.slice(0, at(/Earlier looks/)), /play-5, /, "the look being planned is not an earlier one");
});

test("W1-T18694 the brief leaves out no earlier look, and names the file with those that do not fit", async (t) => {
  const f = fixture(t);
  const looks = (count: number, detail: string) => {
    const ids = Array.from({ length: count }, (_, n) => { f.pass(1000); const saved = playerNote(f, `look ${n}`, `play-${n + 1}`); return saved.state === "conflict" ? "" : saved.note.id; });
    f.outcomes(Object.fromEntries(ids.map((id) => [id, { state: "covered", detail }])));
  };
  const note = { version: 1 as const, id: "note-0123456789abcdef", text: "x", submittedAt: "2026-12-24T15:00:00.000Z", playReport: "play-99" };
  looks(13, "It played well.");
  const listed = (text: string) => [...text.matchAll(/^- (play-\d+), looked at/gm)].map((match) => match[1]);
  const all = Array.from({ length: 13 }, (_, n) => `play-${13 - n}`);
  const brief = playNoteBrief(repository, note, [], earlierPlayNotes(f.stateDir));
  assert.deepEqual(listed(brief), all);
  assert.doesNotMatch(brief, /older, listed the same way/);

  // Reasons too long for one brief: the newest looks stay in it, and the play's folder holds every one.
  f.outcomes(Object.fromEntries(f.notes().map(({ id }) => [id, { state: "covered", detail: "é".repeat(5000) }])));
  const long = playNoteBrief(repository, note, [], earlierPlayNotes(f.stateDir));
  assert.deepEqual(listed(long), all.slice(0, 4));
  assert.match(long, /\n- and 9 older, listed the same way in play-99\/earlier-looks\.txt: read that file before you add a task\./);
  assert.ok(Buffer.byteLength(long) < 64 * 1024, "far inside the one argument a plan run takes");
  f.plays.push({ id: 99, report: reportOf(session()) });
  await f.intake();
  assert.deepEqual(listed(readFileSync(join(f.stateDir, "play-reports", "play-99", "earlier-looks.txt"), "utf8")), all);
});

test("W1-T18694 the brief calls a fault gone only when this play reached the moment the task names", () => {
  const note = { version: 1 as const, id: "note-0123456789abcdef", text: "x", submittedAt: "2026-12-24T15:00:00.000Z", playReport: "play-3" };
  const brief = playNoteBrief(repository, note);
  assert.match(brief, /For a built task, find the picture or the line in this play that shows the same moment as the one the task names/);
  assert.match(brief, /The fault is\s+gone only when that moment is in this play and the fault is not/);
  assert.match(brief, /When this play did not reach the moment, say "not reached" and\s+conclude nothing/);
  assert.match(brief, /When the fault is still there, add a task that names the task that did not fix it/);
  assert.match(brief, /For a finding that led to no task or was closed without a merge, read the reason\. Bring it back only when the reason no longer\s+holds, and say in the rationale what changed/);
  assert.match(brief, /Never add a finding that an open task from the list covers/);
});

test("W1-T18694 the changes a report names are in the note", async (t) => {
  const named = { ...reportOf(session()), changes: ["the start button moved to the middle", "a new sound on a hit"] };
  assert.match(playNoteText(named), /^The fleet played Arcade at commit aaaaaaaaa\.\nWhat this play did that the last plays of main did not:\n- the start button moved to the middle\n- a new sound on a hit\nphone, touch:/);
  const plain = "The fleet played Arcade at commit aaaaaaaaa.\nphone, touch: finished the round with 90 points\n- score: 90\n- frame times are not real here (drawn in software), so they say nothing about smoothness";
  assert.equal(playNoteText(reportOf(session())), plain, "a report without them reads as before");
  assert.equal(playNoteText({ ...reportOf(session()), changes: [] }), plain, "an empty list says nothing");
  const f = fixture(t);
  f.plays.push({ id: 1, report: named });
  await f.intake();
  assert.match(f.notes()[0]!.text, /did not:\n- the start button moved to the middle\n- a new sound on a hit\nNothing has merged since this play\./);
});

test("W1-T18694 a weekly look may bring one improvement and a follow-up look none", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  const weekly = f.notes()[0]!;
  assert.equal(weekly.weekly, true);
  const brief = playNoteBrief(repository, weekly);
  assert.match(brief, /this weekly look may also add one improvement of the graphics, the interface, the feel or the gameplay/);
  assert.match(brief, /is it clear\s+what to do, does it look good, is it fun, where would I stop/);
  assert.match(brief, /Begin its `rationale:` with `Improvement:` and name the picture or\s+the line of the report that shows the need/);
  assert.match(brief, /Add at most 3 tasks in all/);
  assert.match(brief, /Never add a task that costs money, collects data about players, needs an account or changes how a shared leaderboard scores/);

  f.outcomes({ [weekly.id]: planned(["W1-T1"], true) });
  f.plays.push({ id: 2, report: reportOf(session()) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  f.plays.push({ id: 3, report: reportOf(session()) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  const followUp = f.notes().find(({ playReport }) => playReport === "play-3")!;
  assert.deepEqual([followUp.followUp, followUp.weekly], ["play-1", undefined]);
  const faultsOnly = playNoteBrief(repository, followUp);
  assert.doesNotMatch(faultsOnly, /one improvement|Improvement:/);
  assert.match(faultsOnly, /adds no improvement of the look or the gameplay: it only checks faults/);
  assert.match(faultsOnly, /This look follows play-1: all the tasks it led to have merged/);

  // A broken play inside the week is looked at at once, and is no weekly look either.
  f.plays.push({ id: 4, report: reportOf(session({ crashes: ["boom"] })) });
  f.outcomes({ [weekly.id]: planned(["W1-T1"], true), [followUp.id]: { state: "covered", detail: "CLEAR" } });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  assert.equal(f.notes().find(({ playReport }) => playReport === "play-4")!.weekly, undefined);
});

const DAY = 24 * 60 * 60 * 1000;
const weeklyAtOf = (stateDir: string) => (JSON.parse(readFileSync(join(stateDir, "play-reports.json"), "utf8")) as { weeklyAt?: string }).weeklyAt;

test("W1-T18971 a follow-up look or a broken play does not move the weekly look", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  const weeklyAt = f.clock.iso();
  assert.equal(weeklyAtOf(f.stateDir), weeklyAt, "the weekly look writes its time");
  const first = f.notes()[0]!;
  f.outcomes({ [first.id]: planned(["W1-T1"], true) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  f.plays.push({ id: 2, report: reportOf(session()) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  const followUp = f.notes().find(({ playReport }) => playReport === "play-2")!;
  assert.deepEqual([followUp.followUp, followUp.weekly], ["play-1", undefined], "a follow-up look is no weekly look");
  assert.equal(weeklyAtOf(f.stateDir), weeklyAt, "a follow-up look leaves the weekly time where it was");
  f.answer();
  f.pass(3 * DAY - 2 * PLAY_CHECK_MS);
  f.plays.push({ id: 3, report: reportOf(session({ crashes: ["boom"] })) });
  await f.intake();
  assert.equal(f.notes().find(({ playReport }) => playReport === "play-3")!.weekly, undefined);
  assert.equal(weeklyAtOf(f.stateDir), weeklyAt, "a broken play leaves the weekly time where it was");
  f.answer();
  f.pass(4 * DAY);
  f.plays.push({ id: 4, report: reportOf(session()) });
  await f.intake();
  assert.equal(f.notes().find(({ playReport }) => playReport === "play-4")!.weekly, true, "a week after the weekly look, however many looks came between");
  assert.notEqual(weeklyAtOf(f.stateDir), weeklyAt);
});

test("W1-T18971 a game whose state is from before this change gets its weekly look at the next check", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  f.answer();
  const file = join(f.stateDir, "play-reports.json");
  const { weeklyAt: _gone, ...legacy } = JSON.parse(readFileSync(file, "utf8")) as { weeklyAt?: string; checkedAt: string };
  writeFileSync(file, `${JSON.stringify(legacy)}\n`);
  f.pass(60 * 60 * 1000);
  assert.equal(await f.intake(), Date.parse(legacy.checkedAt) + PLAY_CHECK_MS, "the idle daemon wakes at the next check, not in a week");
  f.plays.push({ id: 2, report: reportOf(session()) });
  f.pass(PLAY_CHECK_MS);
  await f.intake();
  const weekly = f.notes().find(({ playReport }) => playReport === "play-2");
  assert.equal(weekly?.weekly, true, "its weekly look is made inside the week of its last look");
  assert.equal(weeklyAtOf(f.stateDir), f.clock.iso());
});

test("W1-T18694 plays of pull requests do not hide the newest play of main", async (t) => {
  const f = fixture(t);
  f.plays.push({ id: 5, report: reportOf(session()) });
  for (let id = 6; id < 46; id += 1) f.plays.push({ id, report: reportOf(session()), branch: "claude/x" });
  f.plays.push({ id: 46, report: reportOf(session()), fork: true });
  await f.intake();
  assert.deepEqual(f.notes().map(({ playReport }) => playReport), ["play-5"], "40 plays of pull requests and a fork in a row hide nothing");
  assert.ok(f.asked.some((path) => /\/actions\/workflows\/play\.yml\/runs\?branch=main&/.test(path)), "GitHub is asked for the runs of main");
  assert.equal(f.asked.filter((path) => path.includes("/artifacts?name=play-report") && !path.includes("/runs/")).length, 0);
});

test("W1-T18694 the note lists what merged since the play", async (t) => {
  const f = fixture(t);
  const commit = (letter: string, message: string) => ({ sha: letter.repeat(40), commit: { message } });
  f.later.value = { ahead_by: 30, files: [{ filename: "src/ui/start.ts" }, { filename: "src/board.ts" }],
    commits: [commit("b", "fix: the start button shows\n\nlong body"), commit("d", "chore: empty"), commit("e", "chore: big"), commit("f", "chore: unread"),
      ...Array.from({ length: 26 }, (_, n) => commit("c", `chore: change ${n}`))] };
  Object.assign(f.changed, { b: ["src/ui/start.ts"], c: ["src/board.ts", "src/rules.ts"], d: [], e: Array.from({ length: 14 }, (_, n) => `f${n}.ts`) });
  f.plays.push({ id: 1, report: reportOf(session()) });
  await f.intake();
  const text = f.notes()[0]!.text;
  assert.ok(f.asked.includes(`repos/craigoley/arcade/compare/${"a".repeat(40)}...main?per_page=100`), "one read of the compare");
  assert.equal(f.asked.filter((path) => path.includes("/compare/")).length, 1);
  assert.match(text, /Merged since this play \(30\); the pictures are older than all of it:\n- bbbbbbbbb fix: the start button shows \(changed src\/ui\/start\.ts\)\n/);
  assert.match(text, /\n- ccccccccc chore: change 0 \(changed src\/board\.ts, src\/rules\.ts\)\n/, "each commit is listed with its own files");
  assert.match(text, /\n- ddddddddd chore: empty \(changed no file\)\n- eeeeeeeee chore: big \(changed f0\.ts, .*f11\.ts and 2 more\)\n/);
  assert.match(text, /\n- fffffffff chore: unread \(its files are unknown: GitHub did not answer\)\n/, "one unread commit stops nothing");
  assert.match(text, /\n- and 5 more\nphone, touch:/);
  assert.doesNotMatch(text, /long body/);
  assert.equal(f.rows.find(({ step }) => step === "play_report.noted")!.later, 30);

  // Commits that touch many files never push out what the players saw; the folder beside the pictures holds every one.
  const many = fixture(t);
  many.later.value = { ahead_by: 20, commits: Array.from({ length: 20 }, (_, n) => commit("e", `chore: wide ${n}`)) };
  many.changed.e = Array.from({ length: 14 }, (_, n) => `src/a/long/enough/folder/name/file-${n}.ts`);
  many.plays.push({ id: 1, report: reportOf(session()) });
  await many.intake();
  const wide = many.notes()[0]!.text;
  assert.match(wide, /\n- and 13 more; later-changes\.txt beside the pictures lists 20\nphone, touch:/);
  assert.match(wide, /- frame times are not real here[^\n]*$/, "the note still ends with the last session");
  const whole = readFileSync(join(many.stateDir, "play-reports", "play-1", "later-changes.txt"), "utf8");
  assert.equal(whole.match(/^- eeeeeeeee chore: wide \d+ \(changed .*file-13\.ts\)$/gm)?.length, 20);

  const brief = playNoteBrief(repository, f.notes()[0]!);
  assert.match(brief, /The pictures are older than those commits, so a picture can never show that\s+one of them failed/);
  assert.match(brief, /add no task for it and name that commit in your last line/);
  assert.match(brief, /When the note says that later changes are unknown, go on/);

  // GitHub not answering is said in the note and stops nothing.
  const g = fixture(t);
  g.later.value = new Error("HTTP 502");
  g.plays.push({ id: 1, report: reportOf(session()) });
  await g.intake();
  assert.match(g.notes()[0]!.text, /What merged since this play is unknown: GitHub did not answer/);
  assert.deepEqual([g.rows.at(-1)!.step, g.rows.at(-1)!.later, g.rows.at(-1)!.later_error], ["play_report.noted", "unknown", "HTTP 502"]);
});

test("W1-T18997 a game is played again once every task of its last look that was not withdrawn has merged", async (t) => {
  const setup = async () => {
    const f = fixture(t);
    f.plays.push({ id: 1, report: reportOf(session()) });
    await f.intake();
    return { f, look: f.notes()[0]!.id };
  };
  const merged = new Set(["W1-T1"]), withdrawn = new Set(["W1-T2"]);
  const planner = (f: ReturnType<typeof fixture>) => productNotesPlanner({ repository, stateDir: f.stateDir, checkout: f.root, ledgerPath: join(f.stateDir, "ledger.ndjson"),
    clock: f.clock, prState: () => "open", gateway: { async productPlan() { return { outcome: "queued" }; } } });
  const tick = { admissionHold: () => undefined, inPlan: () => true, isMerged: (id: string) => merged.has(id), isWithdrawn: (id: string) => withdrawn.has(id) };

  const { f, look } = await setup();
  const plan = planner(f);
  const check = async () => { f.pass(PLAY_CHECK_MS); await plan(tick); return f.intake(); };
  f.outcomes({ [look]: planned(["W1-T1", "W1-T2", "W1-T3"], false) });
  await check();
  assert.deepEqual(f.started, [], "a task that can be built and has not merged keeps the look waiting");
  merged.add("W1-T3");
  await check();
  await check();
  assert.equal(f.started.length, 1, "the withdrawn task is not waited for, and the follow-up starts once");
  assert.deepEqual(f.rows.at(-1), { step: "play_report.play_started", repo: "craigoley/arcade", follows: "play-1" });

  const all = await setup();
  const planAll = planner(all.f);
  all.f.outcomes({ [all.look]: planned(["W1-T2"], false) });
  all.f.pass(PLAY_CHECK_MS);
  await planAll(tick);
  await all.f.intake();
  assert.deepEqual(all.f.started, [], "a look whose tasks were all withdrawn is covered and is not followed up");
});
