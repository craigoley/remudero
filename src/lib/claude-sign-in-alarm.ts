/**
 * W1-T19822: a Claude sign-in ends on a fixed date, about four weeks after it was made. Renewing it does not move the
 * date. When it passes, the server refuses the next renewal and the Claude program empties the shared store, which stops
 * all Claude work. This module warns before that date, and raises a refused renewal and an emptied store when they are
 * found. It reads dates and says whether tokens are present; it never returns, logs or stores a token.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { Escalation } from "./escalate.js";
import { appendLedger } from "./ledger.js";
import { classifyWorkerCredentialFile, sharedClaudeCredentialDir, type ClaudeCredentialHealRefusal, type ClaudeFleetEarlyRefresh } from "./worker-home.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const CLAUDE_SIGN_IN_FIRST_WARNING_MS = 7 * DAY_MS;
export const CLAUDE_SIGN_IN_LAST_WARNING_MS = 2 * DAY_MS;
/** A notice still undelivered after this long was left by a process that died, so another daemon may raise it. */
const CLAIM_STALE_MS = 10 * 60 * 1000;

export type ClaudeSignInStage = "first-warning" | "last-warning" | "refused" | "ended";

export interface ClaudeSignInNotice {
  stage: ClaudeSignInStage;
  /** One sign-in keeps one id through all its stages. */
  id: string;
  /** The fixed end of the sign-in; absent when the store does not record one. */
  endsAtMs?: number;
  /** When running Claude work stops: the end of the last access token. */
  worksUntilMs?: number;
}

const finite = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

interface StoreDates { empty: boolean; writtenAtMs: number; id: string; endsAtMs?: number; worksUntilMs?: number }

/** The dates of the shared store. `undefined` when there is no store, or its file cannot be read as a sign-in. */
function readStoreDates(realHome: string): StoreDates | undefined {
  const file = join(sharedClaudeCredentialDir(realHome), ".credentials.json");
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8");
  const verdict = classifyWorkerCredentialFile(() => raw);
  if (verdict.kind === "unusable" && verdict.reasonClass !== "credential-file-empty") return undefined;
  const dates = (JSON.parse(raw) as { claudeAiOauth: Record<string, unknown> }).claudeAiOauth;
  const endsAtMs = finite(dates.refreshTokenExpiresAt);
  const worksUntilMs = finite(dates.expiresAt);
  const writtenAtMs = statSync(file).mtimeMs;
  return {
    empty: verdict.kind === "unusable",
    writtenAtMs,
    id: endsAtMs !== undefined ? String(endsAtMs) : `undated-${Math.round(worksUntilMs ?? writtenAtMs)}`,
    ...(endsAtMs !== undefined ? { endsAtMs } : {}),
    ...(worksUntilMs !== undefined ? { worksUntilMs } : {}),
  };
}

/** The most urgent notice the store calls for now. A refusal says nothing about a sign-in written after it. */
function claudeSignInNotice(store: StoreDates, nowMs: number, refusedAtMs: number | undefined): ClaudeSignInNotice | undefined {
  const { empty, writtenAtMs, ...dates } = store;
  if (empty) return { stage: "ended", ...dates };
  const leftMs = store.endsAtMs === undefined ? Number.POSITIVE_INFINITY : store.endsAtMs - nowMs;
  if ((refusedAtMs !== undefined && writtenAtMs <= refusedAtMs) || leftMs <= 0) return { stage: "refused", ...dates };
  if (leftMs <= CLAUDE_SIGN_IN_LAST_WARNING_MS) return { stage: "last-warning", ...dates };
  if (leftMs <= CLAUDE_SIGN_IN_FIRST_WARNING_MS) return { stage: "first-warning", ...dates };
  return undefined;
}

const utc = (ms: number): string => `${fixedClock(ms).iso().slice(0, 16).replace("T", " ")} UTC`;

/** What a person reads. A host `/login` alone is not enough while the old sign-in still works: core copies it into the
 *  store only when the store is unusable, and refuses it when it is the older file. So both ways write the store itself. */
export function claudeSignInEscalation(notice: ClaudeSignInNotice, realHome: string): Escalation {
  const ends = notice.endsAtMs === undefined ? undefined : utc(notice.endsAtMs);
  const summary = {
    "first-warning": `Claude sign-in ends ${ends}: sign in again this week`,
    "last-warning": `Claude sign-in ends ${ends}: sign in again now`,
    refused: `Claude refused to renew the sign-in: sign in again now${notice.worksUntilMs === undefined ? "" : `, Claude work stops ${utc(notice.worksUntilMs)}`}`,
    ended: "Claude sign-in has ended: Claude work is stopped until you sign in again",
  }[notice.stage];
  const command = `docker exec -it -u node -e CLAUDE_CONFIG_DIR=${sharedClaudeCredentialDir(realHome)} remudero-daemon claude auth login`;
  return {
    class: "MANUAL",
    taskId: `CLAUDE-SIGN-IN:${notice.stage}:${notice.id}`,
    summary,
    detail: `${ends === undefined ? "The store records no end date for this sign-in." : `This sign-in ends ${ends}.`} ` +
      "A sign-in lasts about four weeks, and renewing it does not move its end. One new sign-in covers every daemon on this " +
      "host, and nothing needs a restart. This issue closes itself after it.",
    options: [
      { label: "Sign in from the Console", detail: "Open Connections in the Console, start the Claude login and paste the code.", kind: { type: "operator-only" } },
      { label: "Sign in on the host", detail: `Run \`${command}\`, open the link and paste the code.`, kind: { type: "operator-only" } },
    ],
    recommendation: "Sign in from the Console",
    consequence: notice.stage === "ended"
      ? "No Claude work starts. Other providers carry it, and paid ones cost money."
      : "Claude work stops when the sign-in ends. Other providers carry it then, and paid ones cost money.",
  };
}

/** When this process's last renewal was refused: the daemon's usage read makes the renewal, and its watch reads this. */
let renewalRefusedAtMs: number | undefined;

/** The two outcomes of a usage read's sign-in work that were never logged: the renewal, and a refused repair. */
export function claudeSignInUsageSinks(ledgerPath: string): {
  onEarlyRefresh: (outcome: ClaudeFleetEarlyRefresh) => void;
  onHealRefused: (refusal: ClaudeCredentialHealRefusal) => void;
} {
  const row = (step: string, fields: Record<string, unknown>): void => {
    try {
      appendLedger(ledgerPath, { run_id: "USAGE-PROBE", task_id: "DAEMON", step, ...fields });
    } catch (error) {
      // A full disk must not fail the usage read this rides on.
      console.error(JSON.stringify({ event: "usage.credential_ledger_failed", reason: String((error as Error)?.message ?? error) }));
    }
  };
  return {
    onEarlyRefresh: (outcome) => {
      if (outcome.kind === "busy") return;
      renewalRefusedAtMs = outcome.kind === "refused" && outcome.reasonClass === "credential-file-empty" ? systemClock.now() : undefined;
      if (outcome.kind === "fresh") return;
      row("usage.credential_refresh", {
        outcome: outcome.kind,
        ...("expiresAtMs" in outcome ? { expires_at: fixedClock(outcome.expiresAtMs).iso() } : {}),
        ...("reasonClass" in outcome ? { reason: outcome.reasonClass } : {}),
        ...("retainedCopy" in outcome && outcome.retainedCopy !== undefined ? { copy_kept: true } : {}),
      });
    },
    onHealRefused: (refusal) => row("usage.credential_heal_refused", { reason: refusal.reason, prior_verdict: refusal.priorVerdict }),
  };
}

export interface ClaudeSignInWatchPorts {
  realHome: string;
  raise: (escalation: Escalation) => string | Promise<string>;
  close?: (url: string, comment: string) => unknown;
  log: (step: string, fields: Record<string, unknown>) => void;
  clock?: Clock;
  /** Defaults to what this process's last renewal reported. */
  renewalRefusedAtMs?: number;
}

/** Take a notice for this process: made exclusively, or taken over from a process that died before it delivered. */
function claim(marker: string, nowMs: number): boolean {
  try {
    writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  const held = statSync(marker);
  if (held.size === 0 && nowMs - held.mtimeMs > CLAIM_STALE_MS) rmSync(marker, { force: true });
  return false;
}

/** Raise what the store calls for, once per host: every daemon shares the store, so the notes of what was raised sit
 *  beside it. After a new sign-in the issues of the old one are closed. Never throws. */
export async function watchClaudeSignIn(ports: ClaudeSignInWatchPorts): Promise<void> {
  try {
    const store = readStoreDates(ports.realHome);
    if (store === undefined) return;
    const nowMs = (ports.clock ?? systemClock).now();
    const notes = join(dirname(sharedClaudeCredentialDir(ports.realHome)), ".sign-in-notices");
    const notice = claudeSignInNotice(store, nowMs, ports.renewalRefusedAtMs ?? renewalRefusedAtMs);
    if (notice === undefined) return void await closeOldNotices(notes, store.id, ports);
    mkdirSync(notes, { recursive: true, mode: 0o700 });
    const marker = join(notes, `${notice.id}.${notice.stage}`);
    if (!claim(marker, nowMs)) return;
    try {
      const url = await ports.raise(claudeSignInEscalation(notice, ports.realHome));
      if (!url) throw new Error("the issue was not delivered");
      writeFileSync(marker, url);
      ports.log("claude.sign_in_raised", { stage: notice.stage, issue_url: url,
        ...(notice.endsAtMs !== undefined ? { ends_at: fixedClock(notice.endsAtMs).iso() } : {}) });
    } catch (error) {
      rmSync(marker, { force: true });
      throw error;
    }
  } catch (error) {
    ports.log("claude.sign_in_watch_failed", { reason: String((error as Error)?.message ?? error).slice(0, 300) });
  }
}

async function closeOldNotices(notes: string, currentId: string, ports: ClaudeSignInWatchPorts): Promise<void> {
  if (!ports.close || !existsSync(notes)) return;
  for (const name of readdirSync(notes)) {
    if (name.startsWith(`${currentId}.`)) continue;
    const url = readFileSync(join(notes, name), "utf8");
    if (url.startsWith("https://")) await ports.close(url, "W1-T19822: Claude has a new sign-in. Closing automatically.");
    rmSync(join(notes, name), { force: true });
  }
}
