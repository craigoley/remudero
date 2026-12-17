/**
 * W1-T13680 — `rmd move-task`: a recoverable two-repository move of one preview-admitted public task into the ops
 * catalog. Each run reads both mains at pinned commits and takes AT MOST ONE step:
 *
 *   WAIT      a plan-move- pull request is open in either repository: nothing else happens until it lands or closes.
 *   CONVERGE  an id both mains hold (a pending move), or one a public mover removal names that neither holds:
 *             - the ops copy equals the bound original and the public copy is unchanged and unowned: REMOVE opens the
 *               public removal pull request;
 *             - the public copy was amended, is claimed, has a run branch or an open pull request: ROLLBACK opens an
 *               ops pull request removing the ops copy, and the public copy stays;
 *             - neither main holds it while public history names its mover removal: RESTORE opens a public pull
 *               request restoring the bound original bytes at their path.
 *   PICK      nothing is pending: COPY opens one ops pull request adding the preview's candidate at its public path,
 *             byte for byte plus one `moved_from: remudero@<public commit>` line after its id line.
 *   COMPLETE  only ops holds an id with moved_from and public history names its removal: nothing opens, and the
 *             reservation ref is confirmed unchanged.
 *
 * W1-T14345: one step carries a batch. COPY adds every task of the preview's batch in one commit; CONVERGE takes every
 * id both mains hold at once, rolling back each owned one in one ops pull request, then removing the rest in one public
 * pull request (one migration note and one Remudero-Moved-To trailer per removed record); RESTORE restores every
 * id neither holds in one. An id held (its ops copy differs, its reservation is gone) is left out rather than holding
 * the rest. A batch of one uses the individual task's branch and trailers.
 *
 * The mover never deletes a record it has not first found byte-identical in the other catalog, never uses a run-
 * branch or a Remudero-Task line (so neither merge credits the task as built), and pushes, deletes and mints no
 * refs/rmd-id reservation. Any unreadable or incomplete read is UNKNOWN and takes no step. Without --apply it prints
 * the step it would take and writes nothing to either repository.
 *
 * W1-T16038: with or without --apply, a move in flight past the bound its finished moves set writes one local
 * plan_move.stalled row. The dry run observes too: it is the read the daemon janitor still makes while it stands down
 * on a wait or a hold, and that stand-down is where a stalled move sits. `--observe-stalls` runs only the observation:
 * the child the janitor spawns while its own last step holds the gate, where it makes no dry run.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseYaml, parseDocument } from "yaml";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { loadConfig } from "./config.js";
import { quantileOf } from "./daemon-memory-policy.js";
import { appendLedgerWhole, ledgerRotationLockPath, tryAcquireRotationLock, type LedgerLine } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { readLedgerUnionRawLinesAsync } from "./ledger-union.js";
import { assertLedgerPathNotLive } from "./live-write-guard.js";
import { MOVED_FROM_VALUE, defaultGitRunnerAsync, withoutOneMovedFromLine, type Plan } from "./plan.js";
import {
  MOVE_COPY_RECEIPT, PreviewUnknown, type OpsGateNamedReader, type BatchFits, catalog, liveHeadJudge, migrationOptions, publicReferences, readState, refs, selectPlanTaskMigration, unknown,
  heldAtBase, moveReservation, unresolvedCitations, type CatalogOriginal, type MigrationGraphqlReader, type MigrationOptions, type PreviewState,
} from "./plan-task-migration.js";
import { planPrPreflightAllows, planPrPreflightAtCommitAsync, ratifyPrCreateRestArgs, renderAcceptanceBlock, type PlanPrPreflightResult } from "./plan-pr-emitter.js";
import { ghJsonAsync } from "./github-transport.js";
import type { OpsCatalogBoundsIo } from "./ops-catalog-source.js";
import { isInFlightCatalogMove, taskIdFromRunBranch } from "./status.js";

export const MOVE_STEP = "plan.move.step";
export const MOVED_TO_TRAILER = "Remudero-Moved-To:";
export const MOVE_RESTORED_TRAILER = "Remudero-Move-Restored:";
export const MOVE_ROLLBACK_TRAILER = "Remudero-Move-Rollback:";
export const MOVE_RESERVATION_TRAILER = "Remudero-Move-Reservation:";
export const MOVE_BRANCH_PREFIX = "plan-move-";
const MOVE_STALLED = "plan_move.stalled";
const STALL_BACKSTOP_MS = 24 * 60 * 60 * 1000;
const MIN_FINISHED_MOVES = 5;

export type MoveStep = "copy" | "remove" | "rollback" | "restore" | "wait" | "complete" | "none" | "held" | "unknown";
type Json = Record<string, unknown>;
type PullRequest = { title: string; body: string; head: string; base: string };
type Preflight = (repoDir: string, commit: string, pr: { title: string; body: string; headRef: string; codeRoot?: string; publicCommit?: string; bodyProofRoot?: "plan" }) => Promise<PlanPrPreflightResult>;

export interface MovePorts {
  /** Every row this verb writes: one `plan.move.step` per step taken. Required: a mover never writes silently. */
  ledger: (row: { run_id: string; task_id: string; step: string } & Json) => void;
  /** The ledger used to check and record stalled moves. Defaults to the CLI's instance ledger. */
  stallLedgerPath?: string;
  /** The GraphQL reader the preview and the mover share; the CLI's own read by default. */
  graphql?: MigrationGraphqlReader;
  /** Open one pull request; GitHub's REST create by default. */
  createPull?: (repository: string, pr: PullRequest) => Promise<{ number: number; url: string }>;
  /** The plan-PR emitter's preflight over the exact commit about to be pushed. */
  preflight?: Preflight;
  /** The epoch milliseconds a mover branch is named with. */
  clock?: Clock;
  /** W1-T14345: the readings the ops catalog's derived bounds take; the live ones by default. */
  bounds?: OpsCatalogBoundsIo;
  /** W1-T14714: the longest pull request body a batch may make; GitHub's own limit by default. */
  bodyLimit?: number;
  /** W1-T14875: what a closed copy pull request's failed ops-gate run named; the live job-log read by default. */
  opsGateNamed?: OpsGateNamedReader;
  print?: (line: string) => void;
}

/** What one public mover commit in history says it did. */
interface MoverEvent { kind: "removed" | "restored"; id: string; commit: string; path: string; blob: string; reservation?: string }
type StepKind = Exclude<MoveStep, "wait" | "complete" | "none" | "held" | "unknown">;
/** One task's part of a step: the path it writes (`text`) or removes (no `text`), and the receipt lines it adds. */
interface Planned {
  step: StepKind;
  id: string; repository: "public" | "ops"; path: string; blob?: string; text?: string; reason?: string;
  title: string; message: string; evidence: Json;
}
/** W1-T14345: one step's whole write: one commit of every member's change, one branch, one pull request. */
interface PlannedStep { step: StepKind; repository: "public" | "ops"; members: Planned[]; title: string; message: string }

/** A batch of one is the member's own step, byte for byte; a batch names its count and carries every member's lines. */
function stepOf(members: Planned[]): PlannedStep {
  const [first] = members as [Planned, ...Planned[]];
  if (members.length === 1) return { step: first.step, repository: first.repository, members, title: first.title, message: first.message };
  const lines = (m: Planned) => m.message.slice(m.message.lastIndexOf("\n\n") + 2);
  const what: Record<StepKind, [string, string]> = {
    copy: [`move ${members.length} tasks into the ops catalog`, "Each public record, byte for byte, plus one moved_from line after its id line."],
    remove: [`move ${members.length} tasks to the ops catalog`, "The ops catalog holds each of these records byte for byte plus its moved_from line."],
    rollback: [`roll back the move of ${members.length} tasks into the ops catalog`, "Each public copy is owned, so it stays and its ops copy is removed."],
    restore: [`restore ${members.length} tasks after an interrupted move`, "Neither catalog holds these records, and public history names each one's mover removal."],
  };
  const [subject, prose] = what[first.step];
  return { step: first.step, repository: first.repository, members, title: `chore(plan): ${subject}`,
    message: `chore(plan): ${subject}\n\n${prose}\n\n${members.map(lines).join("")}` };
}

/** PRIMARY CONTROL (GitHub's, not ours): GitHub refuses a pull request body longer than this: "body is too long (maximum is 65536 characters)". */
export const GITHUB_PULL_REQUEST_BODY_LIMIT = 65_536;
const migrationReceiptPath = (id: string): string => `plan/notes/migration-${id}.md`;
const sourceBlobLine = (member: Planned): string => `Source blob: ${member.blob ?? unknown("source_blob_unreadable")}`;

/** Keep the removal trailers at the end of the body, with one Acceptance proof for the lead receipt. */
function bodyOf(step: PlannedStep): string {
  const start = step.message.indexOf("\n\n") + 2;
  if (step.step !== "remove") return step.message.slice(start);
  const lead = step.members.reduce((first, member) => member.id < first.id ? member : first);
  const acceptance = renderAcceptanceBlock([{
    claim: "The migration receipt records the exact source blob.",
    proof: `grep: ^${sourceBlobLine(lead)}$ in ${migrationReceiptPath(lead.id)}`,
  }]).replace(/^Acceptance:/, "## Acceptance");
  const trailers = step.message.lastIndexOf("\n\n") + 2;
  return `${step.message.slice(start, trailers)}${acceptance}\n\n${step.message.slice(trailers)}`;
}

type ReceiptOptions = { publicCommit: string; opsRepo: string; opsCommit: string };
const COPY_SUMMARY = "The public record, byte for byte, plus one moved_from line after its id line.";
const REMOVE_SUMMARY = "The ops catalog holds this record byte for byte plus its moved_from line.";
/** The receipt lines one member adds to a COPY step. */
const copyReceipt = (o: ReceiptOptions, id: string, path: string, blob: string, reservation: string) =>
  `${MOVE_COPY_RECEIPT} ${id} path=${path} blob=${blob} from=remudero@${o.publicCommit}\n${MOVE_RESERVATION_TRAILER} ${id} ${reservation}\n`;
/** The receipt lines one member adds to a REMOVE step. */
const removeReceipt = (o: ReceiptOptions, id: string, path: string, blob: string, reservation: string) =>
  `${MOVED_TO_TRAILER} ${o.opsRepo}@${o.opsCommit} ${id} path=${path} blob=${blob}\n${MOVE_RESERVATION_TRAILER} ${id} ${reservation}\n`;
/**
 * W1-T14714: a batch fits when both pull requests it makes, the ops COPY and the public REMOVE of exactly those records,
 * stay within GitHub's body limit. The remove is sized on today's ops commit, which has the length its real one will.
 */
export function batchFits(o: ReceiptOptions, publicRefs: ReadonlyMap<string, string>, limit = GITHUB_PULL_REQUEST_BODY_LIMIT): BatchFits {
  return batch => (["copy", "remove"] as const).every(step => {
    const receipt = step === "copy" ? copyReceipt : removeReceipt;
    const summary = step === "copy" ? COPY_SUMMARY : REMOVE_SUMMARY;
    const members = batch.map((m): Planned => ({ step, id: m.id, repository: step === "copy" ? "ops" : "public", path: m.path, blob: m.blob, title: "", evidence: {},
      message: `\n\n${summary}\n\n${receipt(o, m.id, m.path, m.blob, publicRefs.get(`refs/rmd-id/${m.id}`) ?? heldAtBase(o.publicCommit))}` }));
    return bodyOf(stepOf(members)).length <= limit;
  });
}

/** W1-T14592: the one proof-discrimination line a moved shard's already-passing proof produces (plan-pr-emitter.ts sortShardProof). */
const STALE_SHARD_PROOF = /^shard proof (".*") passes at origin\/main too$/;
const TRUNCATED_DETAIL = /^… \d+ more line\(s\)$/;
/** The acceptance proofs a record's own bytes declare; none when they do not parse (that member is then never dropped). */
function recordProofs(text: string | undefined): string[] {
  const doc = parseDocument(text ?? "");
  if (doc.errors.length > 0) return [];
  const js = doc.toJS() as unknown;
  const rec = (Array.isArray(js) ? js[0] : js) as { acceptance?: unknown } | null;
  return Array.isArray(rec?.acceptance) ? rec.acceptance.flatMap(a => typeof (a as { proof?: unknown })?.proof === "string" ? [(a as { proof: string }).proof] : []) : [];
}
/**
 * W1-T14592: when a refusal is ONLY proof-discrimination and every line it shows is a moved shard proof that already
 * passes on core, the members carrying one of those proofs (each with the proof that names it); otherwise undefined.
 * A truncated detail shows the first proofs only: the rebuild's own refusal names the rest.
 */
function staleProofDrops(verdict: PlanPrPreflightResult, members: readonly Planned[]): Array<{ id: string; proof: string }> | undefined {
  if (verdict.failures.length === 0 || verdict.failures.some(f => f.check !== "proof-discrimination")) return undefined;
  const lines = verdict.failures.flatMap(f => f.lines ?? [f.firstLine]).filter(line => !TRUNCATED_DETAIL.test(line));
  if (lines.some(line => !STALE_SHARD_PROOF.test(line))) return undefined;
  // The emitter writes each line as `shard proof ${JSON.stringify(proof)} passes at origin/main too`: compare whole lines.
  const shown = new Set(lines);
  const drops = members.flatMap(m => {
    const proof = recordProofs(m.text).find(p => shown.has(`shard proof ${JSON.stringify(p)} passes at origin/main too`));
    return proof === undefined ? [] : [{ id: m.id, proof }];
  });
  return drops.length > 0 ? drops : undefined;
}

const defaultCreatePull = async (repository: string, pr: PullRequest): Promise<{ number: number; url: string }> => {
  const [owner, repo] = repository.split("/");
  const row = await ghJsonAsync(ratifyPrCreateRestArgs(owner!, repo!, pr)) as { number?: unknown; html_url?: unknown } | null;
  if (typeof row?.number !== "number" || typeof row.html_url !== "string") throw new Error("pull_request_unconfirmed");
  return { number: row.number, url: row.html_url };
};
const defaultPreflight: Preflight = (repoDir, commit, pr) => planPrPreflightAtCommitAsync(repoDir, commit, pr);

/** The plan reader's own Git runner (one `git -C <root>` spawn with optional stdin); both roots are operator checkouts. */
const git = (root: string, args: readonly string[], stdin?: string): Promise<string> => defaultGitRunnerAsync(root)([...args], stdin);
const blobOf = (text: string): string => { const b = Buffer.from(text); return createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex"); };

/** The original bytes plus one moved_from line after the id line, or unknown when the record has no plain id line. */
export function withMovedFromLine(original: string, id: string, publicCommit: string): string {
  const lines = original.split(/(?<=\n)/);
  // The id line is matched as text, never compiled into a RegExp, so no character of the id can act as a pattern.
  const isIdLine = (line: string): boolean => {
    const body = line.replace(/\r?\n?$/, "");
    return body.startsWith("- id:") && body.slice("- id:".length).replace(/^[ \t]*/, "").replace(/[ \t]*$/, "") === id;
  };
  const at = lines.findIndex(isIdLine);
  const indent = /^([ \t]+)\S/.exec(lines[at + 1] ?? "")?.[1];
  if (at < 0 || indent === undefined) return unknown("copy_shape");
  const copy = [...lines.slice(0, at + 1), `${indent}moved_from: remudero@${publicCommit}\n`, ...lines.slice(at + 1)].join("");
  const parsed: unknown = parseYaml(copy, { logLevel: "silent" });
  const entry = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] as Json : undefined;
  return entry?.id === id && entry.moved_from === `remudero@${publicCommit}` && withoutOneMovedFromLine(copy) === original ? copy : unknown("copy_shape");
}

/** The trailer lines the mover writes into public history: the newest event per id. */
async function moverHistory(root: string, commit: string): Promise<Map<string, MoverEvent>> {
  const out = await git(root, ["log", "--format=%H%x1f%B%x1e", "--extended-regexp", `--grep=^(${MOVED_TO_TRAILER}|${MOVE_RESTORED_TRAILER})`, commit]);
  const latest = new Map<string, MoverEvent>();
  for (const entry of out.split("\x1e")) {
    const [sha, body] = entry.trim().split("\x1f");
    if (!sha || body === undefined) continue;
    const reservations = new Map([...body.matchAll(/^Remudero-Move-Reservation: (\S+) ([0-9a-f]{40}|held-at=remudero@[0-9a-f]{40})$/gm)].map(m => [m[1]!, m[2]!]));
    for (const m of body.matchAll(/^Remudero-Moved-To: \S+@[0-9a-f]{40} (\S+) path=(\S+) blob=([0-9a-f]{40})$/gm)) {
      if (!latest.has(m[1]!)) latest.set(m[1]!, { kind: "removed", id: m[1]!, commit: sha, path: m[2]!, blob: m[3]!, reservation: reservations.get(m[1]!) });
    }
    for (const m of body.matchAll(/^Remudero-Move-Restored: (\S+) path=(\S+) blob=([0-9a-f]{40})/gm)) {
      if (!latest.has(m[1]!)) latest.set(m[1]!, { kind: "restored", id: m[1]!, commit: sha, path: m[2]!, blob: m[3]! });
    }
  }
  return latest;
}

interface CopyMember { id: string; path: string; blob: string; source: string }
interface MoveCopy { commit: string; at: number; members: CopyMember[]; removedAt: Map<string, number> }

async function moveReceipts(root: string, pin: string, trailer: string): Promise<Array<{ commit: string; at: number; body: string }>> {
  const out = await git(root, ["log", "--first-parent", "--format=%H%x1f%ct%x1f%B%x1e", `--grep=^${trailer}`, pin]);
  return out.trim().split("\x1e").filter(entry => entry.trim()).map(entry => {
    const [commit, seconds, body] = entry.trim().split("\x1f", 3) as [string, string, string];
    return { commit, at: Number(seconds) * 1000, body };
  });
}

/** Writes one row per held move past its bound; answers the epoch ms the earliest held move inside it will cross. */
async function observeStalledMoves(o: MigrationOptions, publicPlan: Plan, opsPlan: Plan, ports: MovePorts, clock: Clock): Promise<number | undefined> {
  const shared = opsPlan.tasks.filter(task => publicPlan.byId.has(task.id));
  if (shared.length === 0 || shared.some(task => !isInFlightCatalogMove(publicPlan.byId.get(task.id)!, task))) return undefined;
  const [copiesOnMain, removalsOnMain, ancestry] = await Promise.all([
    moveReceipts(o.opsRoot, o.opsCommit, MOVE_COPY_RECEIPT),
    moveReceipts(o.publicRoot, o.publicCommit, MOVED_TO_TRAILER),
    git(o.opsRoot, ["rev-list", "--first-parent", o.opsCommit]),
  ]);
  const copies: MoveCopy[] = copiesOnMain.map(({ commit, at, body }) => ({ commit, at, removedAt: new Map(),
    members: [...body.matchAll(/^Remudero-Move-Copy: (\S+) path=(\S+) blob=([0-9a-f]{40}) from=(remudero@[0-9a-f]{40})$/gm)]
      .map(([, id, path, blob, source]) => ({ id: id!, path: path!, blob: blob!, source: source! })) }));
  const positions = new Map(ancestry.trim().split("\n").map((sha, index) => [sha, index]));
  const copiesById = new Map<string, MoveCopy[]>();
  for (const copy of copies) for (const { id } of copy.members) {
    const prior = copiesById.get(id);
    if (prior) prior.push(copy); else copiesById.set(id, [copy]);
  }
  for (const { at, body } of removalsOnMain) {
    for (const [, repository, pin, id, path, blob] of body.matchAll(/^Remudero-Moved-To: (\S+)@([0-9a-f]{40}) (\S+) path=(\S+) blob=([0-9a-f]{40})$/gm)) {
      const pinnedAt = positions.get(pin!);
      if (repository !== o.opsRepo || pinnedAt === undefined) continue;
      // A retry can copy the same id and blob. The removal's ops pin selects the copy it actually saw.
      const copy = copiesById.get(id!)?.find(candidate => positions.get(candidate.commit)! >= pinnedAt);
      if (copy && at >= copy.at && copy.members.some(member => member.id === id && member.path === path && member.blob === blob)) {
        copy.removedAt.set(id!, Math.min(at, copy.removedAt.get(id!) ?? at));
      }
    }
  }
  // date(), never now(): now() names the mover's branch, and an observation takes no reading a step counts on.
  const now = clock.date().getTime(), durations: number[] = [];
  for (const copy of copies) {
    if (copy.members.length === 0 || copy.removedAt.size !== copy.members.length) continue;
    const finished = Math.max(...copy.removedAt.values());
    if (finished <= now) durations.push(finished - copy.at);
  }
  const bound = durations.length < MIN_FINISHED_MOVES ? STALL_BACKSTOP_MS : quantileOf(durations, 0.9)!;
  const heldByMove = new Map<MoveCopy, string[]>();
  let due: number | undefined;
  for (const task of shared) {
    const copy = copiesById.get(task.id)?.[0];
    if (!copy || !copy.members.some(member => member.id === task.id && member.path === task.sourcePath && member.source === task.moved_from)) continue;
    if (now - copy.at <= bound) { due = Math.min(due ?? Infinity, copy.at + bound); continue; }
    const ids = heldByMove.get(copy) ?? [];
    ids.push(task.id);
    heldByMove.set(copy, ids);
  }
  if (heldByMove.size === 0) return due;

  const ledger = ports.stallLedgerPath ?? ledgerPathFor(loadConfig());
  assertLedgerPathNotLive(ledger);
  const stateDir = dirname(ledger);
  mkdirSync(stateDir, { recursive: true });
  // Serialize observers and keep the prior alert from moving to an archive during the read.
  const release = tryAcquireRotationLock(ledgerRotationLockPath(ledger));
  if (!release) throw new Error("catalog move stall ledger rotating");
  try {
    const sinceTs = fixedClock(Math.min(...[...heldByMove.keys()].map(copy => copy.at))).iso();
    const history = await readLedgerUnionRawLinesAsync(stateDir, { step: MOVE_STALLED, sinceTs, refuseIncomplete: true });
    if (!history.ok) throw new Error("catalog move stall ledger unreadable");
    const reported = new Set(history.rawLines.map(raw => (JSON.parse(raw) as LedgerLine).move_id));
    for (const [copy, heldIds] of heldByMove) {
      const moveId = `${o.opsRepo}@${copy.commit}`;
      if (reported.has(moveId)) continue;
      const written = appendLedgerWhole(ledger, { step: MOVE_STALLED, run_id: moveId, task_id: heldIds.sort()[0]!,
        move_id: moveId, age_ms: now - copy.at, bound_ms: bound, held_ids: heldIds, samples: durations.length }, { clock });
      if (!written) throw new Error("catalog move stall row write incomplete");
    }
  } finally {
    release();
  }
  return due;
}

/** What owns the public copy right now: a claim, a run branch, or an open pull request on the id or its record. */
function publicOwner(id: string, path: string, remote: Map<string, string>, open: Json[]): string | undefined {
  if (remote.has(`refs/rmd-dispatch/${id}`)) return "claimed";
  if ([...remote.keys()].some(ref => ref.startsWith("refs/heads/") && taskIdFromRunBranch(ref.slice(11)) === id)) return "run_branch";
  const files = (pr: Json) => (pr.files as { nodes?: Json[] } | undefined)?.nodes ?? [];
  if (open.some(pr => taskIdFromRunBranch(String(pr.headRefName)) === id || String(pr.body).split(/\r?\n/).includes(`Remudero-Task: ${id}`) ||
    files(pr).some(file => file.path === path))) return "open_pull_request";
  return undefined;
}

async function readBytes(root: string, spec: string): Promise<string | undefined> {
  const kind = await git(root, ["cat-file", "-t", spec]).then(out => out.trim(), () => undefined);
  return kind === "blob" ? git(root, ["cat-file", "blob", spec]) : undefined;
}

/** The tree `treeish` names with `path` set to `blob`, or removed when `blob` is undefined, built with mktree only. */
async function treeWith(root: string, treeish: string, path: string, blob: string | undefined): Promise<string> {
  const edit = async (tree: string | undefined, parts: string[]): Promise<string | undefined> => {
    const entries = tree === undefined ? [] : (await git(root, ["ls-tree", "-z", tree])).split("\0").filter(Boolean);
    const [name, ...rest] = parts as [string, ...string[]];
    const kept = entries.filter(entry => entry.slice(entry.indexOf("\t") + 1) !== name);
    const current = entries.find(entry => entry.slice(entry.indexOf("\t") + 1) === name);
    let child: string | undefined;
    if (rest.length === 0) child = blob === undefined ? undefined : `100644 blob ${blob}\t${name}`;
    else {
      const sub = await edit(current === undefined ? undefined : /^040000 tree ([0-9a-f]{40})\t/.exec(current)?.[1] ?? unknown("tree_shape"), rest);
      child = sub === undefined ? undefined : `040000 tree ${sub}\t${name}`;
    }
    const next = [...kept, ...(child === undefined ? [] : [child])];
    return next.length === 0 ? undefined : (await git(root, ["mktree", "-z"], next.map(entry => `${entry}\0`).join(""))).trim();
  };
  return (await edit(treeish, path.split("/"))) ?? unknown("tree_shape");
}

/**
 * W1-T14856: the preflight's id checks read the root's `refs/remotes/origin/main` as the base. The mover reads main's
 * head as a SHA and fetches it without writing that ref, so on a shared checkout the ref can lag the commit this step is
 * built on, and a record that main already holds then reads as one this step adds. Fast-forward the ref to the parent
 * before the preflight, only when the ref is absent or an ancestor of it: a ref already at or past the parent, or on
 * another line, is left as it is.
 */
export async function fastForwardTrackingMain(root: string, parent: string): Promise<"advanced" | "unchanged"> {
  const ref = "refs/remotes/origin/main";
  // for-each-ref answers an absent ref with no line and exit 0, so a failed read still throws and is never "absent".
  const current = (await git(root, ["for-each-ref", "--format=%(objectname)", ref])).trim();
  if (current === parent) return "unchanged";
  if (current !== "" && !(await git(root, ["merge-base", "--is-ancestor", current, parent]).then(() => true, () => false))) return "unchanged";
  await git(root, ["update-ref", ref, parent, ...(current === "" ? [] : [current])]);
  return "advanced";
}

async function commitOn(root: string, parent: string, tree: string, message: string): Promise<string> {
  // A host with no git identity (a CI runner) still records the mover as the author; a configured identity wins.
  // `git config` exits 1 for an unset key; any unread identity falls back to the named mover identity below.
  const named = await git(root, ["config", "user.email"]).then(email => email.trim() !== "", () => false);
  const identity = named ? [] : ["-c", "user.name=rmd move-task", "-c", "user.email=move-task@remudero.invalid"];
  return (await git(root, [...identity, "commit-tree", tree, "-p", parent, "-F", "-"], message)).trim();
}

function plannedConverge(o: MigrationOptions, state: PreviewState, publicRefs: Map<string, string>, id: string,
  pub: CatalogOriginal, opsCopy: CatalogOriginal, bound: { text: string; blob: string; commit: string },
  referred: ReadonlySet<string>, cited: ReadonlySet<string>): Planned | { held: string } {
  if (withoutOneMovedFromLine(opsCopy.text) !== bound.text) return { held: "ops_copy_differs" };
  if (opsCopy.path !== pub.path) return { held: "path_differs" };
  const amended = pub.blob !== bound.blob ? "amended" : undefined;
  const owner = amended ?? (referred.has(id) ? "public_referrers" : cited.has(id) ? "public_citations" : publicOwner(id, pub.path, publicRefs, state.open));
  const evidence = { boundCommit: bound.commit, boundBlob: bound.blob, publicBlob: pub.blob, opsBlob: opsCopy.blob, owner: owner ?? null };
  if (owner !== undefined) {
    return { step: "rollback", id, repository: "ops", path: opsCopy.path, reason: owner, evidence,
      title: `chore(plan): roll back the move of ${id} into the ops catalog`,
      message: `chore(plan): roll back the move of ${id} into the ops catalog\n\nThe public copy is ${owner}, so it stays and this ops copy is removed.\n\n${MOVE_ROLLBACK_TRAILER} ${id} path=${opsCopy.path} reason=${owner}\n` };
  }
  // W1-T14993: the public plan holds the record at this base (pub is its copy there), as ops-gate check_reserved accepts.
  const reservation = moveReservation(id, publicRefs, { commit: o.publicCommit, ids: new Set([id]) });
  if (reservation === undefined) return { held: "reservation_absent" };
  return { step: "remove", id, repository: "public", path: pub.path, blob: bound.blob, evidence: { ...evidence, reservation },
    title: `chore(plan): move ${id} to the ops catalog`,
    message: `chore(plan): move ${id} to the ops catalog\n\n${REMOVE_SUMMARY}\n\n` +
      removeReceipt(o, id, pub.path, bound.blob, reservation) };
}

/** The whole transaction, one step per run. Exits 0 when the read completed (a step, a wait, a hold or nothing to do),
 *  1 when the evidence was unknown or a write failed, 2 on bad usage. */
export async function movePlanTask(args: readonly string[], ports: MovePorts): Promise<number> {
  const print = ports.print ?? ((line: string) => console.log(line));
  const apply = args.includes("--apply");
  const observeOnly = args.includes("--observe-stalls");
  const o = migrationOptions(args.filter(arg => arg !== "--apply" && arg !== "--observe-stalls"));
  if (!o || args.filter(arg => arg === "--apply").length > 1 || args.filter(arg => arg === "--observe-stalls").length > 1 || (apply && observeOnly)) {
    print(JSON.stringify({ step: "unknown", reason: "usage" })); return 2;
  }
  const reader = ports.graphql, clock = ports.clock ?? systemClock;
  const report = (step: MoveStep, extra: Json = {}): number => {
    print(JSON.stringify({ step, applied: false, publicCommit: o.publicCommit, opsCommit: o.opsCommit, ...extra }));
    return step === "unknown" ? 1 : 0;
  };
  let planned: PlannedStep;
  // W1-T16038: the opened step's answer carries what its observation saw, so the janitor holding that step knows
  // when the next crossing is due; a failed observation says so, and the janitor then observes on its next tick.
  let stalls: Json = {};
  try {
    const publicRefs = await refs(o.publicRoot, o.publicRepo), opsRefs = await refs(o.opsRoot, o.opsRepo);
    const pub = await catalog(o.publicRoot, o.publicCommit), ops = await catalog(o.opsRoot, o.opsCommit, true);
    if (observeOnly) {
      const due = await observeStalledMoves(o, pub.plan, ops.plan, ports, clock);
      return report("none", due === undefined ? {} : { stallDueAtMs: due });
    }
    const state = await readState(o, publicRefs, opsRefs, { reader, movers: true });
    try {
      const due = await observeStalledMoves(o, pub.plan, ops.plan, ports, clock);
      if (due !== undefined) stalls = { stallDueAtMs: due };
    } catch (error) {
      void error;
      stalls = { stallObservation: "failed" };
      console.warn("move-task: catalog move stall observation failed");
    }
    const open = [...(state.publicMoves ?? []).map(pr => ({ repository: o.publicRepo, number: pr.number, head: pr.headRefName })),
      ...(state.opsMoves ?? []).map(pr => ({ repository: o.opsRepo, number: pr.number, head: pr.headRefName }))];
    if (open.length > 0) return report("wait", { openMovePullRequests: open });
    const history = await moverHistory(o.publicRoot, o.publicCommit);
    const shared = ops.plan.tasks.filter(task => pub.plan.byId.has(task.id)).map(task => task.id).sort();
    // W1-T14345: every pending id at once. An owned one is rolled back first, then the rest removed together; a held
    // one is left out, and holds the step only when nothing else can converge.
    // A copy a public record that stays still names (depends_on or superseded_by) is rolled back: removing it would
    // leave that reference dangling, so the REMOVE's checks would fail at every pass. Shared referrers move with it.
    const sharedIds = new Set(shared);
    const referred = publicReferences(pub.plan.tasks.filter(task => !sharedIds.has(task.id)));
    // W1-T14993: a copied record with no reservation ref that a public file cited after its copy is rolled back too,
    // read at this commit, since its REMOVE would leave the id unresolved for task-id-existence at every pass.
    const leavingShared = new Set(shared.map(id => pub.originals.get(id)!.path));
    const cited = new Set<string>();
    for (const id of shared) {
      if (!publicRefs.has(`refs/rmd-id/${id}`) && (await unresolvedCitations(o.publicRoot, o.publicCommit, id, leavingShared)).length > 0) cited.add(id);
    }
    const converge = async (): Promise<PlannedStep | { held: string; id: string } | undefined> => {
      const held: Array<{ held: string; id: string }> = [];
      const steps: Planned[] = [];
      for (const id of shared) {
        const moved = ops.plan.byId.get(id)!.moved_from;
        const source = moved === undefined ? undefined : MOVED_FROM_VALUE.exec(moved)?.[1];
        if (source === undefined) return unknown("catalog_conflict");
        const opsCopy = ops.originals.get(id)!, pubCopy = pub.originals.get(id)!;
        const text = await readBytes(o.publicRoot, `${source}:${opsCopy.path}`);
        if (text === undefined) { held.push({ held: "bound_original_unreadable", id }); continue; }
        const step = plannedConverge(o, state, publicRefs, id, pubCopy, opsCopy, { text, blob: blobOf(text), commit: source }, referred, cited);
        if ("held" in step) held.push({ ...step, id }); else steps.push(step);
      }
      const rollbacks = steps.filter(step => step.step === "rollback");
      if (steps.length > 0) return stepOf(rollbacks.length > 0 ? rollbacks : steps);
      if (held.length > 0) return held[0];
      const restores: Planned[] = [];
      for (const event of history.values()) {
        if (event.kind !== "removed" || pub.plan.byId.has(event.id) || ops.plan.byId.has(event.id)) continue;
        // A trailer is not evidence by itself: its commit must really leave the path empty.
        if (await readBytes(o.publicRoot, `${event.commit}:${event.path}`) !== undefined) continue;
        const text = await readBytes(o.publicRoot, event.blob);
        if (text === undefined || blobOf(text) !== event.blob) { held.push({ held: "bound_original_unreadable", id: event.id }); continue; }
        restores.push({ step: "restore", id: event.id, repository: "public", path: event.path, blob: event.blob, text,
          evidence: { removalCommit: event.commit, boundBlob: event.blob, heldBy: "neither" },
          title: `chore(plan): restore ${event.id} after an interrupted move`,
          message: `chore(plan): restore ${event.id} after an interrupted move\n\nNeither catalog holds this record, and public history names its mover removal.\n\n` +
            `${MOVE_RESTORED_TRAILER} ${event.id} path=${event.path} blob=${event.blob} removal=${event.commit}\n` });
      }
      return restores.length > 0 ? stepOf(restores) : held[0];
    };
    const step = await converge();
    if (step !== undefined && "held" in step) return report("held", { id: step.id, reason: step.held });
    // COMPLETE evidence: every removal only ops now holds, with its reservation ref unchanged since the removal.
    const completed = [...history.values()].filter(event => event.kind === "removed" && !pub.plan.byId.has(event.id) && ops.plan.byId.get(event.id)?.moved_from !== undefined)
      .map(event => ({ id: event.id, removalCommit: event.commit, reservation: publicRefs.get(`refs/rmd-id/${event.id}`) ?? null,
        // W1-T14993: a removal held at its base stays unchanged while the id stays unreserved.
        reservationUnchanged: event.reservation !== undefined && (publicRefs.get(`refs/rmd-id/${event.id}`) ??
          (event.reservation.startsWith("held-at=") ? event.reservation : undefined)) === event.reservation }));
    if (step !== undefined) planned = step;
    else {
      const selection = await selectPlanTaskMigration(o, reader, ports.bounds, batchFits(o, publicRefs, ports.bodyLimit), ports.opsGateNamed);
      if (selection.candidate === undefined) return report(completed.length > 0 ? "complete" : "none", { completed, refused: selection.refused.length,
        // W1-T14870: every record selection refused and why, so a stand-down names what stays on core.
        refusals: selection.refused });
      const members: Planned[] = [];
      for (const candidate of selection.batch) {
        const id = String(candidate.id), path = String(candidate.sourcePath), original = String(candidate.yaml);
        if (await readBytes(o.opsRoot, `${o.opsCommit}:${path}`) !== undefined) return unknown("ops_path_taken");
        const reservation = moveReservation(id, publicRefs, { commit: o.publicCommit, ids: pub.plan.byId }) ?? unknown("reservation_absent");
        const text = withMovedFromLine(original, id, o.publicCommit);
        members.push({ step: "copy", id, repository: "ops", path, text, blob: String(candidate.sourceBlob),
          evidence: { sourceCommit: o.publicCommit, sourceBlob: candidate.sourceBlob, reservation },
          title: `chore(plan): move ${id} into the ops catalog`,
          message: `chore(plan): move ${id} into the ops catalog\n\n${COPY_SUMMARY}\n\n` +
            copyReceipt(o, id, path, String(candidate.sourceBlob), reservation) });
      }
      planned = stepOf(members);
    }
    // W1-T14447: a main that moved past its pin is admitted only when its range touches none of the step's records or
    // receipts (the selection judged its own reads; this judges the step's). The step is still written on the pin.
    const carried = planned.members.map(m => ({ id: m.id, path: m.path, files: [m.path] }));
    for (const member of planned.members) {
      if (member.step !== "remove") continue;
      const path = migrationReceiptPath(member.id);
      carried.push({ id: member.id, path, files: [path] });
    }
    await liveHeadJudge(o, { public: pub.paths, ops: ops.paths })(state, carried);
    // ── Write: one commit, the emitter's preflight, one branch push, one pull request, one ledger row. ──
    const repository = planned.repository === "public" ? o.publicRepo : o.opsRepo;
    const root = planned.repository === "public" ? o.publicRoot : o.opsRoot;
    const parent = planned.repository === "public" ? o.publicCommit : o.opsCommit;
    const base = planned.repository === "public" ? state.publicBranch : state.opsBranch;
    // W1-T14592: every refusal this step met, and the copy members each proof-discrimination refusal dropped.
    const refusals: Array<{ check: string; first_lines: string[] }> = [];
    const dropped: Array<{ id: string; proof: string }> = [];
    for (;;) {
      const [lead] = planned.members as [Planned, ...Planned[]];
      const batched = planned.members.length > 1;
      // A batch of one prints and records exactly what a one-task step always did; a batch adds every member's id.
      const ids = batched ? { ids: planned.members.map(m => m.id) } : {};
      // A copy's evidence also names every completed move, once per step.
      const evidence = { ...(batched ? { tasks: planned.members.map(m => ({ id: m.id, path: m.path, reason: m.reason ?? null, ...m.evidence })) } : lead.evidence),
        ...(planned.step === "copy" ? { completed } : {}) };
      if (!apply) return report(planned.step, { id: lead.id, ...ids, would: true, repository: planned.repository, path: lead.path, reason: lead.reason ?? null, evidence });
      let tree = `${parent}^{tree}`;
      for (const member of planned.members) {
        const blob = member.text === undefined ? undefined : (await git(root, ["hash-object", "-w", "--stdin"], member.text)).trim();
        tree = await treeWith(root, tree, member.path, blob);
        if (member.step !== "remove") continue;
        const path = migrationReceiptPath(member.id);
        const exists = (await git(root, ["ls-tree", "--name-only", parent, "--", path])).trim() !== "";
        const prior = exists ? await git(root, ["cat-file", "blob", `${parent}:${path}`]) : "";
        const separator = prior === "" ? "" : prior.endsWith("\n") ? "\n" : "\n\n";
        const receipt = `${prior}${separator}${sourceBlobLine(member)}\nOps landing: ${o.opsRepo}@${o.opsCommit}\n`;
        const receiptBlob = (await git(root, ["hash-object", "-w", "--stdin"], receipt)).trim();
        tree = await treeWith(root, tree, path, receiptBlob);
      }
      const commit = await commitOn(root, parent, tree, planned.message);
      // A one-task step names its task, which the review requires of a single receipt; a batch's branch names its shape.
      const branch = `${MOVE_BRANCH_PREFIX}${batched ? "batch" : lead.id}-${clock.now()}`;
      const body = bodyOf(planned);
      await fastForwardTrackingMain(root, parent);
      const verdict = await (ports.preflight ?? defaultPreflight)(root, commit, { title: planned.title, body, headRef: branch,
        ...(planned.repository === "ops" ? { codeRoot: o.publicRoot, publicCommit: o.publicCommit, bodyProofRoot: "plan" as const } : {}) });
      const allowed = planPrPreflightAllows(verdict, { lane: "move-task", branch });
      if (!allowed) refusals.push(...verdict.failures.map(f => ({ check: f.check, first_lines: f.lines ?? [f.firstLine] })));
      // A preflight check that could not run is reported, never refusing (the emitter's rule); the row names it.
      const row = (outcome: string, extra: Json = {}) => ports.ledger({ run_id: branch, task_id: lead.id, step: MOVE_STEP, move_step: planned.step, outcome,
        repository, public_commit: o.publicCommit, ops_commit: o.opsCommit, commit, preflight_unreadable: verdict.unreadable.map(f => f.check),
        // W1-T14592: what each unreadable check printed, so the row names why it could not run.
        ...(verdict.unreadable.length > 0 ? { unreadable_lines: verdict.unreadable.map(f => ({ check: f.check, first_line: f.firstLine })) } : {}),
        ...(batched ? { task_ids: ids.ids } : {}), ...(refusals.length > 0 ? { failures: refusals } : {}), ...(dropped.length > 0 ? { dropped } : {}), ...extra });
      if (!allowed) {
        // W1-T14592: a copy refused ONLY because some members' proofs already pass on core drops exactly those members
        // and is judged again by the same preflight; anything else, or a refusal that names no member, stands down.
        const drops = planned.step === "copy" ? staleProofDrops(verdict, planned.members) : undefined;
        let kept = drops === undefined ? [] : planned.members.filter(m => !drops.some(d => d.id === m.id));
        // W1-T14993: a kept member with no reservation ref whose citer was just dropped would be left cited at its REMOVE.
        for (let changed = drops !== undefined; changed;) {
          changed = false;
          const leaving = new Set(kept.map(m => m.path));
          for (const m of kept) {
            if (publicRefs.has(`refs/rmd-id/${m.id}`) || (await unresolvedCitations(o.publicRoot, o.publicCommit, m.id, leaving)).length === 0) continue;
            drops!.push({ id: m.id, proof: "citation_unresolved" });
            kept = kept.filter(k => k.id !== m.id);
            changed = true;
            break;
          }
        }
        if (drops !== undefined && kept.length > 0) {
          dropped.push(...drops);
          planned = stepOf(kept);
          continue;
        }
        row("preflight_refused");
        print(JSON.stringify({ step: planned.step, applied: false, id: lead.id, ...ids, outcome: "preflight_refused", failures: verdict.failures.map(f => f.check),
          ...(dropped.length > 0 ? { dropped } : {}) }));
        return 1;
      }
      let pr: { number: number; url: string };
      let outcome = "push_failed";
      try {
        await git(root, ["push", "--quiet", `https://github.com/${repository}.git`, `${commit}:refs/heads/${branch}`]);
        outcome = "pull_request_failed";
        pr = await (ports.createPull ?? defaultCreatePull)(repository, { title: planned.title, body, head: branch, base });
      } catch (error) {
        // Either half leaves no pull request: the next run reads the same state and takes the same step on a new branch.
        void error;
        row(outcome);
        print(JSON.stringify({ step: planned.step, applied: false, id: lead.id, ...ids, outcome }));
        return 1;
      }
      row("opened", { pull_request: pr.number });
      print(JSON.stringify({ step: planned.step, applied: true, id: lead.id, ...ids, repository, branch, commit, pullRequest: pr.number, url: pr.url,
        publicCommit: o.publicCommit, opsCommit: o.opsCommit, reason: lead.reason ?? null, evidence, ...stalls }));
      return 0;
    }
  } catch (error) {
    // Raw Git/API/parser errors can carry private paths or record bytes: report the named reason only.
    return report("unknown", { reason: error instanceof PreviewUnknown ? error.reason : "unreadable_evidence" });
  }
}
