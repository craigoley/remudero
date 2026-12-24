/**
 * One parsed plan per file identity for every reader in a thread (E37). Serve's views worker held a parse of core's
 * plan per view (now, task, repositories) and its slow lane one per pass; each parse is tens of MB. The readers keep
 * their own change keys and ask here when one moves; this answers from the held parse while no plan file has changed.
 */
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { BroadcastChannel, isMainThread, threadId, workerData } from "node:worker_threads";
import { systemClock } from "./clock.js";
import { loadPlan, loadPlanQuarantiningDuplicates, mergePlanBlobsQuarantiningDuplicates, PlanBlobCache, type Plan, type QuarantinedTask } from "./plan.js";
import { unpackPlanBlobs, type PlanText } from "./serve-plan-reload.js";

type PlanLoad = { plan: Plan; quarantined: QuarantinedTask[] };

/** The commit serve's main thread loaded a plan path from (E43): a generation's working tree never moves, so its
 *  workers follow this instead of their file identity, and answer exactly what the main thread answers. */
export type PlanPin = { path: string; repoDir: string; ref: string };
/** W1-T5894: a pin carries the blobs main read at its ref and main's one gitMs, so a thread parses and never runs git. */
export type PinPost = { pin: PlanPin; text?: PlanText; gitMs?: number };
type PinMessage =
  | ({ type: "pin" } & PinPost)
  | { type: "ask" }
  | { type: "adopted"; pin: PlanPin; threadId: number; threadRole: string; tasks: number; gitMs?: number; parseMs?: number; parsedBlobs: number; reusedBlobs: number }
  | { type: "adopt_failed"; pin: PlanPin; threadId: number; reason: string };
type PinLog = (step: string, extra?: Record<string, unknown>) => void;

export const PLAN_PIN_ADOPTED_STEP = "serve.plan_pin_adopted";
export const PLAN_PIN_ADOPT_FAILED_STEP = "serve.plan_pin_adopt_failed";

/** `load` is the held parse. {@link releaseThreadPlans} trades it for `idle`, which keeps the parse only while a reader does. */
interface HeldPlan {
  identity: string;
  load?: PlanLoad;
  idle?: { plan: WeakRef<Plan>; quarantined: QuarantinedTask[] };
  /** The pin this plan was adopted from: its text is shared by every thread, so a released plan is parsed again from it. */
  pinned?: PinPost;
  ref?: string;
}
const held = new Map<string, HeldPlan>();
const pending = new Map<string, PinPost>();
const published = new Map<string, PinPost>();
const blobCaches = new Map<string, PlanBlobCache>();
/** W1-T14052: receivers outside this process, which the channel below never reaches (the read-model child process). */
const forwarders = new Set<(pinned: PinPost) => void>();
let pinLog: PinLog | undefined;
const pinIdentity = (pin: PlanPin): string => `ref:${pin.repoDir}@${pin.ref}`;
const channel = new BroadcastChannel("remudero-thread-plan-pin");
channel.unref();
const post = (message: PinMessage): void => channel.postMessage(message);
const data = workerData as { kind?: string; lane?: string } | undefined;
const threadRole = isMainThread ? "main" : data?.kind === "remudero-read-model-views"
  ? data.lane === "heavy" ? "heavy" : "views"
  : new Map([
    ["remudero-read-model", "projector"],
    ["remudero-read-model-slow-lane", "slow-lane"],
    ["remudero-console-projection", "console"],
    ["remudero-board-projection", "board"],
  ]).get(data?.kind ?? "") ?? "other";

/** W1-T6278: retain shared text until a reader asks; unread pins supersede without parsing. */
function receiveThreadPlan(message: PinPost): void {
  if (held.get(message.pin.path)?.identity === pinIdentity(message.pin)) return;
  pending.set(message.pin.path, message);
  held.delete(message.pin.path);
}

/** What a thread does with a pin: parse the blobs it carries and hold that plan. A pin without blobs, or blobs that do
 *  not parse, post `adopt_failed` and leave the thread on its previous plan. Exported so the main thread can cover it. */
export function adoptThreadPlan(pinned: PinPost): void {
  const { pin, text, gitMs } = pinned;
  const identity = pinIdentity(pin);
  if (held.get(pin.path)?.identity === identity) return;
  try {
    if (!text) throw new Error(`the pin for ${pin.ref} carried no plan text, and a thread never reads git`);
    const startedAt = systemClock.now();
    const cache = blobCaches.get(pin.path) ?? new PlanBlobCache();
    const read = mergePlanBlobsQuarantiningDuplicates(unpackPlanBlobs(text), cache);
    blobCaches.set(pin.path, cache);
    pending.delete(pin.path);
    held.set(pin.path, { identity, load: { plan: read.plan, quarantined: read.quarantined }, pinned, ref: pin.ref });
    post({ type: "adopted", pin, threadId, threadRole, tasks: read.plan.tasks.length, gitMs, parseMs: systemClock.now() - startedAt, parsedBlobs: cache.parsedBlobs, reusedBlobs: cache.reusedBlobs });
  } catch (err) {
    post({ type: "adopt_failed", pin, threadId, reason: err instanceof Error ? err.message : String(err) });
  }
}

channel.onmessage = (event: unknown): void => {
  const message = (event as { data: PinMessage }).data;
  if (message.type === "pin") receiveThreadPlan(message);
  else if (message.type === "ask") for (const pinned of published.values()) post({ type: "pin", ...pinned });
  else if (message.type === "adopted") pinLog?.(PLAN_PIN_ADOPTED_STEP, { ...message.pin, threadId: message.threadId, threadRole: message.threadRole, tasks: message.tasks, gitMs: message.gitMs, parseMs: message.parseMs, parsedBlobs: message.parsedBlobs, reusedBlobs: message.reusedBlobs });
  else pinLog?.(PLAN_PIN_ADOPT_FAILED_STEP, { ...message.pin, threadId: message.threadId, reason: message.reason });
};
if (!isMainThread) post({ type: "ask" });

/** The main thread installs the plan it just loaded at `pin` and hands every thread the blobs it read there (W1-T5894):
 *  one SharedArrayBuffer, so N threads share one copy and run no git. `log` receives one row per thread that adopts
 *  it, or fails to. */
export function publishThreadPlan(pin: PlanPin, load: PlanLoad & { text?: PlanText; gitMs?: number }, log?: PinLog): void {
  pending.delete(pin.path);
  const pinned: PinPost = { pin, text: load.text, gitMs: load.gitMs };
  held.set(pin.path, { identity: pinIdentity(pin), load: { plan: load.plan, quarantined: load.quarantined }, pinned, ref: pin.ref });
  published.set(pin.path, pinned);
  if (log) pinLog = log;
  post({ type: "pin", ...pinned });
  for (const send of forwarders) send(pinned);
}

/**
 * W1-T14052: a BroadcastChannel reaches only this process's threads, so a read-model child process heard no pin and
 * judged every view against its generation's unmoving working tree, statting each plan file per check. `send` gets
 * every pin this thread has published, now, and each one it publishes later; the returned function stops it.
 */
export function forwardThreadPlans(send: (pinned: PinPost) => void): () => void {
  for (const pinned of published.values()) send(pinned);
  forwarders.add(send);
  return () => void forwarders.delete(send);
}

/**
 * W1-T14052: the child process's side of {@link forwardThreadPlans}. The pin is held here as if this thread had
 * published it: this thread adopts it on its next read, every thread of this process gets it now, and a thread that
 * starts later gets it when it asks. `log` receives each thread's adoption row.
 */
export function acceptForwardedThreadPlan(pinned: PinPost, log?: PinLog): void {
  if (log) pinLog = log;
  published.set(pinned.pin.path, pinned);
  receiveThreadPlan(pinned);
  post({ type: "pin", ...pinned });
}

/** The pinned commit a path answers from in this thread, or "" while it follows its files. Fold it into a change key. */
export function threadPlanPin(path: string): string {
  const next = pending.get(path);
  if (next) return pinIdentity(next.pin);
  const hit = held.get(path);
  return hit?.pinned ? hit.identity : "";
}
/** The commit a path's plan is pinned to in this thread, or undefined while it follows its files: what the plan
 *  served here is as new as, so its freshness is judged from this ref and not the generation's unmoving HEAD. */
export function threadPlanPinnedRef(path: string): string | undefined {
  return pending.get(path)?.pin.ref ?? held.get(path)?.ref;
}
let parse: (path: string) => PlanLoad = (path) => loadPlanQuarantiningDuplicates(path);

function statIdentity(path: string): string {
  try {
    const st = statSync(path);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    // deliberate: an absent file is an identity of its own; the parse reports it with its reason.
    return "-";
  }
}

/** The monolith's and every shard's inode, mtime and size: an edit in place moves it, not only an added shard. */
export function planFilesIdentity(path: string): string {
  const shardDir = join(dirname(path), "tasks.d");
  let shards: string[];
  try {
    shards = readdirSync(shardDir).sort();
  } catch {
    // deliberate: a plan without tasks.d is the unsharded case, as loadPlan reads it.
    shards = [];
  }
  return [statIdentity(path), ...shards.map((name) => `${name}=${statIdentity(join(shardDir, name))}`)].join("\n");
}

/**
 * W1-T18665: gives back the parses no reader in this thread keeps. A view that moves to another thread leaves its plans
 * here, held for nobody: all instances' plans, for the workstreams view. A plan a reader still keeps is answered
 * again, as the same object, so nothing is parsed twice; one nobody keeps is parsed again only if it is asked for.
 */
export function releaseThreadPlans(): void {
  for (const [path, entry] of held) {
    // A pin without its text cannot be parsed again here.
    if (!entry.load || (entry.pinned && !entry.pinned.text)) continue;
    entry.idle = { plan: new WeakRef(entry.load.plan), quarantined: entry.load.quarantined };
    entry.load = undefined;
    blobCaches.delete(path);
  }
}

/** The entry's parse, if it is held or a reader still keeps it; one found through its reader is held again. */
function loadOf(entry: HeldPlan | undefined): PlanLoad | undefined {
  const plan = entry?.idle?.plan.deref();
  if (entry && plan) entry.load = { plan, quarantined: entry.idle!.quarantined };
  if (entry) entry.idle = undefined;
  return entry?.load;
}

/** What `loadPlanQuarantiningDuplicates(path)` answers, parsed once per identity. Read-only to every caller. */
export function threadPlanLoad(path: string): PlanLoad {
  const next = pending.get(path);
  if (next) {
    pending.delete(path);
    adoptThreadPlan(next);
  }
  const hit = held.get(path);
  const kept = loadOf(hit);
  if (hit?.pinned) {
    if (kept) return kept;
    held.delete(path);
    adoptThreadPlan(hit.pinned);
    const again = held.get(path)?.load;
    if (again) return again;
  }
  const identity = planFilesIdentity(path);
  if (kept && hit?.identity === identity) return kept;
  const load = parse(path);
  held.set(path, { identity, load });
  return load;
}

/** What `loadPlanQuarantiningDuplicates(path).plan` answers. */
export function threadPlan(path: string): Plan {
  return threadPlanLoad(path).plan;
}

/** What `loadPlan(path)` answers: the shared parse when it quarantined nothing, else loadPlan's own refusal. */
export function threadStrictPlan(path: string): Plan {
  let load: PlanLoad;
  try {
    load = threadPlanLoad(path);
  } catch {
    // deliberate: the strict read below throws its own error, which callers already report.
    return loadPlan(path);
  }
  return load.quarantined.length === 0 || held.get(path)?.pinned ? load.plan : loadPlan(path);
}

/** Replaces the thread's parser and forgets every held parse; returns the parser it replaced. A test seam. */
export function swapThreadPlanParser(next: (path: string) => PlanLoad): (path: string) => PlanLoad {
  const prior = parse;
  parse = next;
  held.clear();
  pending.clear();
  published.clear();
  blobCaches.clear();
  return prior;
}
