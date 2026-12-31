/**
 * The way from a retrospective's proposal to a task. Every retrospective adds what it saw to the records under
 * plan/proposals.d/, and until W1-T19757 nothing read them: on 2026-12-28 there were 63 open ones, none adopted. A proposal
 * that recent retrospectives keep adding to is put into the inbox registry, where the fleet drafts, judges and files it
 * as it does a follow-up.
 *
 * SWITCH: state/FLEET_LANE_OFF-retro-proposal stops the fleet from filing this kind.
 */
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fixedClock } from "./clock.js";
import { updateProposalRegistryAsync, type UpdateProposalRegistryOpts } from "./inbox.js";
import { loadProposalRecords, type ProposalRecord } from "./plan-proposals.js";

/** The inbox kind of a routed proposal. */
export const RETRO_PROPOSAL_KIND = "retro-proposal";
export const RETRO_PROPOSAL_ROUTED_STEP = "retro_proposal.routed";
export const RETRO_PROPOSAL_COUNT_STEP = "retro_proposal.count";
export const RETRO_PROPOSAL_FAILED_STEP = "retro_proposal.failed";

/** A proposal recurs when this many of the newest retrospectives added to it. One retrospective often repeats the last one. */
const RECURS_IN = 3;
const NEWEST_RETROS = 12;
/** How long a routed proposal is left to its task before more evidence can route it again. */
const AGAIN_AFTER_MS = 28 * 24 * 60 * 60 * 1000;
/** Readings quoted in the inbox item, newest last. */
const QUOTED_READINGS = 3;

interface Reading { retro: number; text: string }
export interface ProposalWithReadings extends ProposalRecord { file: string; readings: Reading[] }

/** A record's readings are its comment paragraphs that begin with the retrospective's number, as in "# R158: ...". */
function readingsOf(source: string): Reading[] {
  const readings: Reading[] = [];
  let open = false;
  for (const line of source.split("\n")) {
    const comment = /^#\s?(.*)$/.exec(line)?.[1];
    if (comment === undefined) { open = false; continue; }
    const begins = /^R(\d+)\b[^:]*:\s*(.*)$/.exec(comment);
    if (begins) readings.push({ retro: Number(begins[1]), text: begins[2]! });
    else if (open) readings.at(-1)!.text += ` ${comment.trim()}`;
    open = begins !== null || (open && comment.trim() !== "");
  }
  return readings;
}

export function readProposals(directory: string): ProposalWithReadings[] {
  const records = new Map(loadProposalRecords(directory).map((record) => [record.id, record]));
  return records.size === 0 ? [] : readdirSync(directory).filter((name) => name.endsWith(".yaml")).sort().flatMap((name) => {
    const record = records.get(/^P\d+/.exec(name)?.[0] ?? "");
    return record === undefined ? [] : [{ ...record, file: name, readings: readingsOf(readFileSync(join(directory, name), "utf8")) }];
  });
}

/** Open proposals that at least {@link RECURS_IN} of the {@link NEWEST_RETROS} newest retrospectives added to, most often first. */
export function recurringProposals(proposals: readonly ProposalWithReadings[]): ProposalWithReadings[] {
  const newest = Math.max(0, ...proposals.flatMap((p) => p.readings.map((r) => r.retro)));
  const recent = (p: ProposalWithReadings): number => new Set(p.readings.filter((r) => r.retro > newest - NEWEST_RETROS).map((r) => r.retro)).size;
  return proposals.filter((p) => p.status === "open" && recent(p) >= RECURS_IN).sort((a, b) => recent(b) - recent(a) || a.id.localeCompare(b.id));
}

export const retroProposalId = (proposal: Pick<ProposalRecord, "id">): string => `${RETRO_PROPOSAL_KIND}:${proposal.id}`;

/** What the drafter reads. The fault is checked first, because a done-check that fails says only that its own fix is absent. */
export function retroProposalSummary(proposal: ProposalWithReadings): string {
  const path = `plan/proposals.d/${proposal.file}`;
  const retros = new Set(proposal.readings.map((r) => r.retro)).size;
  return [
    `retrospective proposal ${proposal.id}: ${proposal.title}`,
    `${retros} retrospectives added evidence to ${path}. The newest:`,
    ...proposal.readings.slice(-QUOTED_READINGS).map((r) => `- R${r.retro}: ${r.text}`),
    "FIRST check at head whether the fault is still there and still costs something. The record is what a retrospective",
    `believed, not a finding. Its done-check (${proposal.falsifier}) proves only that one named fix is absent, and another`,
    "fix may have landed under a different name.",
    `If the fault is gone, or is meant to be so, draft one task that sets ${path} to refuted or superseded and says why.`,
    "If it is there, draft one bounded task that removes its cause. The same task sets the record to adopted and corrects",
    "its done-check when the fix has another name.",
  ].join("\n");
}

/** When each proposal was last routed. The registry forgets an item once it is filed, so it can't answer that. */
type Routed = Record<string, string>;

function readRouted(path: string): Routed {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const routed = JSON.parse(raw) as unknown;
  if (typeof routed !== "object" || routed === null || Array.isArray(routed)) throw new Error(`${basename(path)} is not a record of routed proposals`);
  return routed as Routed;
}

type LogRow = (step: string, fields: Record<string, unknown>) => void;

/** Put at most one recurring proposal into the inbox registry, and record how far the proposals have come. A file of routed
 *  proposals that can't be read throws, because routing without it would file the same proposal again and again. */
export async function routeRecurringProposal(proposalsDir: string, stateDir: string, now: Date, log: LogRow,
  wait: UpdateProposalRegistryOpts): Promise<string | undefined> {
  const proposals = readProposals(proposalsDir);
  const routedPath = join(stateDir, "retro-proposals-routed.json");
  const routed = readRouted(routedPath);
  const recurring = recurringProposals(proposals);
  const next = recurring.find(({ id }) => routed[id] === undefined || now.getTime() - Date.parse(routed[id]) >= AGAIN_AFTER_MS);
  let handedOver: string | undefined;
  if (next !== undefined) {
    const id = retroProposalId(next);
    // Written first: a crash between the two writes costs one proposal four weeks, never a second task for one that was filed.
    routed[next.id] = fixedClock(now.getTime()).iso();
    writeFileSync(`${routedPath}.tmp`, JSON.stringify(routed));
    renameSync(`${routedPath}.tmp`, routedPath);
    const updated = await updateProposalRegistryAsync(join(stateDir, "inbox-proposals.json"),
      (current) => current.some((p) => p.id === id) ? null : [...current, { id, summary: retroProposalSummary(next), evidenceAnchors: [] }], wait);
    if (updated !== null) handedOver = id;
    log(RETRO_PROPOSAL_ROUTED_STEP, { proposal_id: id, already_waiting: updated === null, retros: new Set(next.readings.map((r) => r.retro)).size });
  }
  const withStatus = (status: ProposalRecord["status"], own = proposals): number => own.filter((p) => p.status === status).length;
  const everRouted = proposals.filter((p) => routed[p.id] !== undefined);
  log(RETRO_PROPOSAL_COUNT_STEP, {
    open: withStatus("open"), adopted: withStatus("adopted"), refuted: withStatus("refuted"), superseded: withStatus("superseded"), recurring: recurring.length,
    routed: everRouted.length, routed_open: withStatus("open", everRouted), routed_adopted: withStatus("adopted", everRouted),
    routed_turned_down: withStatus("refuted", everRouted) + withStatus("superseded", everRouted),
  });
  return handedOver;
}

/** {@link routeRecurringProposal} for the retrospective, whose own report matters more: a failure is a row, never a stop. */
export async function routeRecurringProposalSafely(proposalsDir: string, stateDir: string, now: Date, log: LogRow,
  wait: UpdateProposalRegistryOpts): Promise<void> {
  try {
    await routeRecurringProposal(proposalsDir, stateDir, now, log, wait);
  } catch (error) {
    log(RETRO_PROPOSAL_FAILED_STEP, { error: String((error as Error)?.message ?? error) });
  }
}
