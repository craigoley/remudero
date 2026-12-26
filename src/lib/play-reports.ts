// W1-T18667: a game that the fleet manages plays itself on GitHub (its own `play.yml`) and uploads what it saw. This reads
// the newest play of the game's main, and once a week, or at once when a round could not be played, asks the product's
// planner to look at it. The play costs this host nothing; the look is one plan run, held by every admission rule there is.
import { readdir, readFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { copyIntoLane } from "./architect-source-copy.js";
import { systemClock, type Clock } from "./clock.js";
import { writeAtomicAsync } from "./fs-race-safe.js";
import { mutationVerdictArtifactZipRestArgs, zipTextMembers } from "./mutation-verdict-pull.js";
import { PLAY_REPORT_ID, EARLIER_LOOKS_FILE, PRODUCT_NOTE_TEXT_BYTES, earlierLooksText, earlierPlayNotes, playNoteState, productNoteViews, readProductNotes, saveProductNote } from "./product-notes.js";

export const PLAY_ARTIFACT_NAME = "play-report";
export const PLAY_WORKFLOW = "play.yml";
export const PLAY_REPORTS_DIR = "play-reports";
const STATE_FILE = "play-reports.json";
/** How often GitHub is asked for a newer play. */
export const PLAY_CHECK_MS = 6 * 60 * 60 * 1000;
/** How often a game that plays well is looked at. */
export const PLAY_LOOK_MS = 7 * 24 * 60 * 60 * 1000;
/** A report is text and a few pictures (about 1 MB); a file far beyond that is not one. */
const MAX_REPORT_BYTES = 32 * 1024 * 1024;

const lines = z.array(z.string());
const sessionSchema = z.object({
  name: z.string(), outcome: z.string(), finished: z.boolean(),
  facts: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  crashes: lines, consoleErrors: lines, failedRequests: lines,
  frames: z.object({ smoothnessIsReal: z.boolean(), medianMs: z.number(), p95Ms: z.number() }),
});
const reportSchema = z.object({
  version: z.literal(1), game: z.string(), commit: z.string().regex(/^[0-9a-f]{40}$/), playedAt: z.string(), sessions: z.array(sessionSchema),
  /** W1-T18694: lines the game's own workflow writes about what this play did that the last plays of main did not. */
  changes: lines.optional(),
});
export type PlayReport = z.infer<typeof reportSchema>;

// The plays of main are asked for as the runs of the play workflow on that branch, so plays of pull requests never fill the page.
const runsSchema = z.object({ workflow_runs: z.array(z.object({
  id: z.number().int().positive(), head_branch: z.string().nullable(),
  repository: z.object({ id: z.number() }), head_repository: z.object({ id: z.number() }).nullish(),
})) });
const artifactsSchema = z.object({ artifacts: z.array(z.object({ id: z.number().int().positive(), name: z.string(), expired: z.boolean() })) });
const compareSchema = z.object({
  ahead_by: z.number().int().nonnegative(),
  commits: z.array(z.object({ sha: z.string(), commit: z.object({ message: z.string() }) })),
});
const commitFilesSchema = z.object({ files: z.array(z.object({ filename: z.string() })).optional() });
/** Runs of the play workflow looked through for one that kept its report. */
const PLAY_RUNS_READ = 10;
/** The most later commits whose files are asked for, each one read of GitHub. */
const LATER_COMMITS_READ = 25;
/** The most files the note names for one commit, and the room all later commits get in it, so what the players saw keeps its place. */
const LATER_FILES_IN_NOTE = 12;
const LATER_BYTES_IN_NOTE = 4 * 1024;
/** Beside the pictures: every later commit that was read, with all its files. */
export const LATER_CHANGES_FILE = "later-changes.txt";

/** What merged on the game's main since the play, as the note names it. A commit whose files GitHub did not name has `undefined`. */
export type LaterChanges = { known: true; total: number; commits: Array<{ sha: string; title: string; files: string[] | undefined }> } | { known: false };

const stateSchema = z.object({
  version: z.literal(1), checkedAt: z.string().datetime(),
  /** The newest play that was read, looked at or not. */
  readId: z.number().optional(),
  look: z.object({ id: z.number(), at: z.string().datetime() }).optional(),
  /** When the last weekly look was made. A follow-up look or a look of a broken play does not move it; a state without it is due. */
  weeklyAt: z.string().datetime().optional(),
  /** The play that follows the look `of`, started because every task of that look merged; `seen` is the newest play there was then. */
  followUp: z.object({ of: z.number(), seen: z.number(), at: z.string().datetime() }).optional(),
}).strict();
type State = z.infer<typeof stateSchema>;

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

async function readState(stateDir: string): Promise<State | undefined> {
  try { return stateSchema.parse(JSON.parse(await readFile(join(stateDir, STATE_FILE), "utf8"))); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

/** A round that could not be played, or a page that threw. */
export const playIsBroken = (report: PlayReport): boolean =>
  report.sessions.length === 0 || report.sessions.some((session) => !session.finished || session.crashes.length > 0);

function changedFilesText(files: string[] | undefined, most: number): string {
  if (files === undefined) return "its files are unknown: GitHub did not answer";
  if (files.length === 0) return "changed no file";
  const more = files.length - most;
  return `changed ${files.slice(0, most).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The lines that say what merged after the play; the pictures are older than all of it. With `room`, the commits that fit in it. */
function laterChangesText(later: LaterChanges, room?: { bytes: number; files: number }): string[] {
  if (!later.known) return ["What merged since this play is unknown: GitHub did not answer, so the pictures may be older than some change."];
  if (later.total === 0) return ["Nothing has merged since this play."];
  let used = 0;
  const lines = later.commits.map(({ sha, title, files }) => `- ${sha.slice(0, 9)} ${title} (${changedFilesText(files, room?.files ?? Infinity)})`)
    .filter((line) => room === undefined || (used += Buffer.byteLength(line) + 1) <= room.bytes);
  return [`Merged since this play (${later.total}); the pictures are older than all of it:`,
    ...lines, ...(later.total > lines.length ? [`- and ${later.total - lines.length} more${lines.length < later.commits.length ? `; ${LATER_CHANGES_FILE} beside the pictures lists ${later.commits.length}` : ""}`] : [])];
}

/** What the planner reads first. The pictures and the whole report travel beside it. */
export function playNoteText(report: PlayReport, later?: LaterChanges): string {
  const text = [
    `The fleet played ${report.game} at commit ${report.commit.slice(0, 9)}.`,
    ...(report.changes === undefined || report.changes.length === 0 ? []
      : ["What this play did that the last plays of main did not:", ...report.changes.map((line) => `- ${line}`)]),
    ...(later === undefined ? [] : laterChangesText(later, { bytes: LATER_BYTES_IN_NOTE, files: LATER_FILES_IN_NOTE })),
    ...(report.sessions.length === 0 ? ["No player got as far as opening the game."] : []),
    ...report.sessions.flatMap((session) => [
      `${session.name}: ${session.outcome}`,
      ...Object.entries(session.facts).map(([name, value]) => `- ${name}: ${value}`),
      ...session.crashes.map((line) => `- uncaught error: ${line}`),
      ...session.consoleErrors.map((line) => `- console error: ${line}`),
      ...session.failedRequests.map((line) => `- failed request: ${line}`),
      session.frames.smoothnessIsReal ? `- frames: ${session.frames.medianMs} ms median, ${session.frames.p95Ms} ms at 95%`
        : "- frame times are not real here (drawn in software), so they say nothing about smoothness",
    ]),
  ].join("\n").replaceAll("\0", "");
  // The whole report is beside the note, so a cut here loses nothing.
  return Buffer.from(text).subarray(0, PRODUCT_NOTE_TEXT_BYTES - 4).toString("utf8");
}

export interface PlayReportsOptions {
  repository: { owner: string; name: string };
  stateDir: string;
  readJson: (args: string[]) => Promise<unknown>;
  readZip: (args: string[]) => Promise<Buffer>;
  /** Asks GitHub to run the game's play workflow on its main. */
  startPlay: (args: string[]) => Promise<unknown>;
  log: (step: string, extra: Record<string, unknown>) => void;
  clock?: Clock;
}

/**
 * Turns the newest play of a game into one note for its planner. Returns when the clock alone brings the next look, or
 * `undefined` for a repository that never played. A failed read is on the ledger and asked again after {@link PLAY_CHECK_MS}.
 */
export function playReportIntake(options: PlayReportsOptions): () => Promise<number | undefined> {
  const { repository: { owner, name }, stateDir, log } = options;
  const clock = options.clock ?? systemClock;
  const reports = join(stateDir, PLAY_REPORTS_DIR);
  const repo = `${owner}/${name}`;
  const reason = (error: unknown) => String((error as Error)?.message ?? error);
  // The week counts from the last weekly look. A state from before `weeklyAt` has none, so its weekly look is due at once.
  const nextLook = (state: State) => state.look === undefined ? undefined : state.weeklyAt === undefined ? 0 : Date.parse(state.weeklyAt) + PLAY_LOOK_MS;
  /** The follow-up that was started for the last look and has no look of its own yet. */
  const pendingFollowUp = (state: State) => state.followUp !== undefined && state.followUp.of === state.look?.id ? state.followUp : undefined;
  /** What became of the note of the last look. A note that cannot be read is on the ledger and counts as no answer. */
  const lastLookState = (state: State) => {
    if (state.look === undefined) return undefined;
    try { return playNoteState(stateDir, `play-${state.look.id}`); }
    catch (error) { log("play_report.read_failed", { repo, error: reason(error) }); return undefined; }
  };
  /** Never in the past: a look that is due and has no new play yet is tried again at the next check. A look whose tasks are
   *  being built, or whose follow-up play is awaited, is asked about again at each check, so it never sleeps a week away. */
  const wakeAt = (state: State) => {
    const look = nextLook(state);
    if (look === undefined) return undefined;
    const check = Date.parse(state.checkedAt) + PLAY_CHECK_MS;
    const building = pendingFollowUp(state) === undefined && ["planned", "plan_change_open"].includes(lastLookState(state) ?? "");
    return pendingFollowUp(state) !== undefined || building ? check : Math.max(look, check);
  };

  /** The newest play of the repository's own main. Anyone can open a pull request on a public game, so only its own runs count. */
  const newestPlay = async () => {
    const runs = runsSchema.parse(await options.readJson(["api",
      `repos/${owner}/${name}/actions/workflows/${PLAY_WORKFLOW}/runs?branch=main&exclude_pull_requests=true&per_page=${PLAY_RUNS_READ}`])).workflow_runs
      .filter((run) => run.head_branch === "main" && run.head_repository?.id === run.repository.id)
      .sort((x, y) => y.id - x.id);
    for (const run of runs) {
      const artifact = artifactsSchema.parse(await options.readJson(["api", `repos/${owner}/${name}/actions/runs/${run.id}/artifacts?name=${PLAY_ARTIFACT_NAME}`]))
        .artifacts.find(({ name: found, expired }) => found === PLAY_ARTIFACT_NAME && !expired);
      if (artifact !== undefined) return artifact;
    }
    return undefined;
  };

  const clip = (text: string, length: number) => text.replaceAll(/[\u0000-\u001f]/g, " ").trim().slice(0, length);
  /** The files one commit changed. GitHub's compare names the files of all commits together, so each commit is asked for its own. */
  const changedFiles = async (sha: string): Promise<string[] | undefined> => {
    try {
      const { files } = commitFilesSchema.parse(await options.readJson(["api", `repos/${repo}/commits/${sha}`]));
      return (files ?? []).map(({ filename }) => clip(filename, 80));
    } catch (error) {
      log("play_report.read_failed", { repo, commit: sha, error: reason(error) });
      return undefined;
    }
  };

  /** What merged on main after the played commit: one read of GitHub's compare, then one for each commit it names. GitHub not
   *  answering is no reason to skip the look. */
  const laterChanges = async (commit: string): Promise<{ later: LaterChanges; error?: string }> => {
    try {
      const compared = compareSchema.parse(await options.readJson(["api", `repos/${owner}/${name}/compare/${commit}...main?per_page=100`]));
      const commits: Array<{ sha: string; title: string; files: string[] | undefined }> = [];
      for (const { sha, commit: { message } } of compared.commits.slice(0, LATER_COMMITS_READ)) {
        commits.push({ sha, title: clip(message.split("\n")[0] ?? "", 100), files: await changedFiles(sha) });
      }
      return { later: { known: true, total: compared.ahead_by, commits } };
    } catch (error) { return { later: { known: false }, error: reason(error) }; }
  };

  const startNewPlay = (extra: Record<string, unknown>) =>
    options.startPlay(["api", "-X", "POST", `repos/${owner}/${name}/actions/workflows/${PLAY_WORKFLOW}/dispatches`, "-f", "ref=main"])
      .then(() => log("play_report.play_started", { repo, ...extra }));

  const lookAt = async (state: State): Promise<State> => {
    const lookDue = (nextLook(state) ?? 0) <= clock.now();
    const play = await newestPlay();
    const pending = pendingFollowUp(state);
    // Every task of the last look merged and it was not followed up yet: the game is played again with the fixes in it.
    if (state.look !== undefined && pending === undefined && lastLookState(state) === "built") {
      await startNewPlay({ follows: `play-${state.look.id}` });
      return { ...state, followUp: { of: state.look.id, seen: play?.id ?? state.readId ?? 0, at: clock.iso() } };
    }
    if (play === undefined) return state;
    // The first play after the one that was started for a follow-up is looked at at once, also inside the week.
    const followed = pending !== undefined && play.id > pending.seen;
    if (play.id === state.readId && (!lookDue || play.id === state.look?.id)) {
      // The last play was looked at already, so a due look needs a new one.
      if (lookDue) await startNewPlay({});
      return state;
    }
    // One look at a time: the pictures of a look that is still waiting stay where its planner finds them.
    const waiting = new Set(readProductNotes(stateDir).filter((note) => note.playReport !== undefined).map((note) => note.id));
    if (productNoteViews(stateDir).some((note) => waiting.has(note.id) && ["received", "planning", "stuck"].includes(note.state))) return state;

    const members = zipTextMembers(await options.readZip(mutationVerdictArtifactZipRestArgs(owner, name, play.id)))
      .filter((member) => member.name === "report.json" || /^[\w-]+\.(?:jpg|png)$/.test(member.name));
    const json = members.find((member) => member.name === "report.json");
    if (json === undefined) throw new Error(`play ${play.id} holds no report.json`);
    const report = reportSchema.parse(JSON.parse(json.text));
    const broken = playIsBroken(report);
    const read = { ...state, readId: play.id };
    if (!broken && !lookDue && !followed) return read;
    if (members.reduce((bytes, member) => bytes + member.body.length, 0) > MAX_REPORT_BYTES) throw new Error(`play ${play.id} is too large to be a report`);

    const id = `play-${play.id}`;
    const { later, error: laterError } = await laterChanges(report.commit);
    // Only the weekly look may bring an improvement; a follow-up look checks the faults of the look it follows.
    const followsLook = followed && !lookDue ? `play-${pending.of}` : undefined;
    await rm(reports, { recursive: true, force: true });
    await mkdir(join(reports, id), { recursive: true });
    for (const member of members) await writeFile(join(reports, id, member.name), member.body);
    const earlier = earlierPlayNotes(stateDir);
    if (earlier.length > 0) await writeFile(join(reports, id, EARLIER_LOOKS_FILE), earlierLooksText(earlier));
    if (later.known && later.commits.length > 0) await writeFile(join(reports, id, LATER_CHANGES_FILE), laterChangesText(later).join("\n"));
    const saved = saveProductNote(stateDir, { text: playNoteText(report, later), submissionKey: id, playReport: id,
      ...(followsLook === undefined ? {} : { followUp: followsLook }), ...(lookDue ? { weekly: true } : {}) }, clock);
    if (saved.state === "conflict") throw new Error(`${id} was already noted with another text`);
    log("play_report.noted", { repo, note: saved.note.id, play: id, commit: report.commit, broken,
      ...(followsLook === undefined ? {} : { follows: followsLook }), weekly: lookDue,
      later: later.known ? later.total : "unknown", ...(laterError === undefined ? {} : { later_error: laterError }),
      sessions: report.sessions.map((session) => ({ name: session.name, finished: session.finished, crashes: session.crashes.length })) });
    return { ...read, look: { id: play.id, at: clock.iso() }, ...(lookDue ? { weeklyAt: clock.iso() } : {}) };
  };

  return async () => {
    let state: State | undefined;
    try {
      state = await readState(stateDir);
      if (state !== undefined && clock.now() - Date.parse(state.checkedAt) < PLAY_CHECK_MS) return wakeAt(state);
    } catch (error) {
      // Plays are read again from GitHub, so an unreadable file costs one repeated look and never a stop.
      log("play_report.state_unreadable", { repo, error: reason(error) });
      state = undefined;
    }
    let next: State = { ...state, version: 1, checkedAt: clock.iso() };
    try { next = await lookAt(next); }
    catch (error) { log("play_report.read_failed", { repo, error: reason(error) }); }
    await writeAtomicAsync(join(stateDir, STATE_FILE), `${JSON.stringify(next)}\n`);
    return wakeAt(next);
  };
}

/** Puts the pictures that a brief names into the planner's own worktree, the only place its file tools may read. */
export async function copyPlayReportIntoLane(stateDir: string, brief: string, lane: string,
  git: (cwd: string, args: string[]) => Promise<string>): Promise<string | undefined> {
  const id = PLAY_REPORT_ID.exec(brief)?.[0];
  if (id === undefined) return undefined;
  const source = join(stateDir, PLAY_REPORTS_DIR, id);
  try { await readdir(source); }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
  return copyIntoLane(source, lane, id, git);
}
