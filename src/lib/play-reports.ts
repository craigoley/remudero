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
import { PLAY_REPORT_ID, PRODUCT_NOTE_TEXT_BYTES, productNoteViews, readProductNotes, saveProductNote } from "./product-notes.js";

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
});
export type PlayReport = z.infer<typeof reportSchema>;

const artifactsSchema = z.object({ artifacts: z.array(z.object({
  id: z.number().int().positive(), name: z.string(), expired: z.boolean(), created_at: z.string(),
  workflow_run: z.object({ head_branch: z.string().nullable(), repository_id: z.number(), head_repository_id: z.number() }).nullish(),
})) });
const stateSchema = z.object({
  version: z.literal(1), checkedAt: z.string().datetime(),
  /** The newest play that was read, looked at or not. */
  readId: z.number().optional(),
  look: z.object({ id: z.number(), at: z.string().datetime() }).optional(),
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

/** What the planner reads first. The pictures and the whole report travel beside it. */
export function playNoteText(report: PlayReport): string {
  const text = [
    `The fleet played ${report.game} at commit ${report.commit.slice(0, 9)}.`,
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
  const nextLook = (state: State) => state.look === undefined ? undefined : Date.parse(state.look.at) + PLAY_LOOK_MS;
  /** Never in the past: a look that is due and has no new play yet is tried again at the next check. */
  const wakeAt = (state: State) => {
    const look = nextLook(state);
    return look === undefined ? undefined : Math.max(look, Date.parse(state.checkedAt) + PLAY_CHECK_MS);
  };

  const newestPlay = async () => artifactsSchema
    .parse(await options.readJson(["api", `repos/${owner}/${name}/actions/artifacts?name=${PLAY_ARTIFACT_NAME}&per_page=30`])).artifacts
    // Anyone can open a pull request on a public game, so only a play of the repository's own main is believed.
    .filter(({ name: artifact, expired, workflow_run: run }) => artifact === PLAY_ARTIFACT_NAME && !expired &&
      run?.head_branch === "main" && run.head_repository_id === run.repository_id)
    .sort((a, b) => b.id - a.id)[0];

  const lookAt = async (state: State): Promise<State> => {
    const lookDue = (nextLook(state) ?? 0) <= clock.now();
    const play = await newestPlay();
    if (play === undefined) return state;
    if (play.id === state.readId && (!lookDue || play.id === state.look?.id)) {
      // The last play was looked at already, so a due look needs a new one.
      if (lookDue) {
        await options.startPlay(["api", "-X", "POST", `repos/${owner}/${name}/actions/workflows/${PLAY_WORKFLOW}/dispatches`, "-f", "ref=main"]);
        log("play_report.play_started", { repo: `${owner}/${name}` });
      }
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
    if (!broken && !lookDue) return read;
    if (members.reduce((bytes, member) => bytes + member.body.length, 0) > MAX_REPORT_BYTES) throw new Error(`play ${play.id} is too large to be a report`);

    const id = `play-${play.id}`;
    await rm(reports, { recursive: true, force: true });
    await mkdir(join(reports, id), { recursive: true });
    for (const member of members) await writeFile(join(reports, id, member.name), member.body);
    const saved = saveProductNote(stateDir, { text: playNoteText(report), submissionKey: id, playReport: id }, clock);
    if (saved.state === "conflict") throw new Error(`${id} was already noted with another text`);
    log("play_report.noted", { repo: `${owner}/${name}`, note: saved.note.id, play: id, commit: report.commit, broken,
      sessions: report.sessions.map((session) => ({ name: session.name, finished: session.finished, crashes: session.crashes.length })) });
    return { ...read, look: { id: play.id, at: clock.iso() } };
  };

  return async () => {
    let state: State | undefined;
    try {
      state = await readState(stateDir);
      if (state !== undefined && clock.now() - Date.parse(state.checkedAt) < PLAY_CHECK_MS) return wakeAt(state);
    } catch (error) {
      // Plays are read again from GitHub, so an unreadable file costs one repeated look and never a stop.
      log("play_report.state_unreadable", { repo: `${owner}/${name}`, error: String((error as Error)?.message ?? error) });
      state = undefined;
    }
    let next: State = { ...state, version: 1, checkedAt: clock.iso() };
    try { next = await lookAt(next); }
    catch (error) { log("play_report.read_failed", { repo: `${owner}/${name}`, error: String((error as Error)?.message ?? error) }); }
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
