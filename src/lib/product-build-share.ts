/**
 * lib/product-build-share.ts — W1-T17976: PRODUCTS GET ONE BUILD IN THREE WHILE CORE'S QUEUE IS SHORT.
 *
 * Operator ruling 2026-12-22: while core has fewer than 20 open pull requests, one build in three goes to the products. Every
 * daemon draws on the same host, and nothing told core that a product's build was waiting for the memory or CPU core took next.
 *
 * (1) Each daemon keeps one small file under `build-share/` in the shared host directory: the builds it started in the
 *     trailing day, and since when a ready build of its own has been held for want of room on the host.
 * (2) Core reads the products' files before it starts a build. It leaves the place while a product waits, products have had
 *     less than their share, and core's own queue is short. A product with nothing waiting never holds core.
 *
 * It is a share, not a cap: no limit changes, no running worker stops, reviews and fixes are never asked, and a build marked
 * `expedite` starts anyway. A place a product does not take within {@link WAIT_HOLD_MAX_MS} is one it cannot use, so core
 * takes it. The ops repository holds core's own plan, so it counts as neither side.
 */

import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { defaultInstance, defaultMemoryLedgerLocation } from "./host-memory-ledger.js";

export const BUILD_SHARE_SUBDIR = "build-share";
export const PRODUCT_SHARE_HOLD_STEP = "dispatch.product_share_hold";
const WINDOW_MS = 24 * 3_600_000;
/** A held daemon says so again on every tick, so an older row is no evidence that its build still waits. */
export const WAIT_ROW_FRESH_MS = 10 * 60_000;
/** BACKSTOP: how long core leaves a place for one wait before it takes the place itself. A product that can start takes it sooner. */
export const WAIT_HOLD_MAX_MS = 30 * 60_000;
const REPUBLISH_MS = 60_000;

/** The `sweep.productBuildShare*` rows: the products' share of builds, and the open pull requests from which core needs none. */
export interface ProductBuildSharePolicy { share: number; belowOpenPrs: number }

export type BuildShareRole = "core" | "ops" | "product";
export const buildShareRole = (repo: string): BuildShareRole =>
  repo === "remudero" ? "core" : repo === "remudero-ops" ? "ops" : "product";

export interface BuildShareRow {
  schema: 1;
  instance: string;
  repo: string;
  publishedAt: string;
  /** When each build of the trailing day started. */
  startedAt: string[];
  /** Since when a ready build has been held for want of host room, or null with none held. */
  waitingSince: string | null;
}

export interface ProductShareHold { reason: string; waiting: { repo: string; since: string }; productBuilds: number; coreBuilds: number }

/** PURE: the hold on core's next build, or undefined. `spent` names the waits core has already left a place for. */
export function decideProductShare(input: {
  openPrs: number | undefined; coreBuilds: number; rows: readonly BuildShareRow[]; now: number;
  policy: ProductBuildSharePolicy; spent?: ReadonlySet<string>;
}): ProductShareHold | undefined {
  const { openPrs, coreBuilds, now, policy, spent = new Set<string>() } = input;
  if (openPrs === undefined || openPrs >= policy.belowOpenPrs) return undefined;
  const products = input.rows.filter((row) => buildShareRole(row.repo) === "product");
  const waiting = products
    .flatMap((row) => row.waitingSince !== null && Math.abs(now - Date.parse(row.publishedAt)) <= WAIT_ROW_FRESH_MS &&
      !spent.has(waitKey(row.repo, row.waitingSince)) ? [{ repo: row.repo, since: row.waitingSince }] : [])
    .sort((a, b) => a.since.localeCompare(b.since))[0];
  if (waiting === undefined) return undefined;
  const productBuilds = products.reduce((sum, row) => sum + row.startedAt.filter((at) => inWindow(Date.parse(at), now)).length, 0);
  // With no build in the day yet, the waiting product goes first.
  if (productBuilds > 0 && productBuilds >= policy.share * (productBuilds + coreBuilds)) return undefined;
  return { waiting, productBuilds, coreBuilds, reason: `product share hold: a build in ${waiting.repo} has waited for room since ` +
    `${waiting.since}, and products had ${productBuilds} of the last ${productBuilds + coreBuilds} builds` };
}

const inWindow = (at: number, now: number): boolean => at <= now && now - at <= WINDOW_MS;
const waitKey = (repo: string, since: string): string => `${repo}\0${since}`;

function parsedRow(text: string): BuildShareRow | undefined {
  const row = JSON.parse(text) as Partial<BuildShareRow> | null;
  const time = (value: unknown): boolean => typeof value === "string" && Number.isFinite(Date.parse(value));
  return row?.schema === 1 && typeof row.instance === "string" && typeof row.repo === "string" && time(row.publishedAt) &&
    Array.isArray(row.startedAt) && row.startedAt.every(time) && (row.waitingSince === null || time(row.waitingSince))
    ? row as BuildShareRow : undefined;
}

export interface BuildShareBook {
  /** A build of this daemon started. */
  started(): void;
  /** A ready build is held for want of host room since `sinceMs`, or none is. */
  waiting(sinceMs: number | undefined): void;
  /** Core only: the hold on its next build. Always undefined in every other daemon. */
  hold(surface: string, openPrs: number | undefined): ProductShareHold | undefined;
}

export interface BuildShareOptions {
  repo: string;
  root: string;
  policy: ProductBuildSharePolicy;
  log: (step: string, payload: Record<string, unknown>) => void;
  dir?: string;
  instance?: string;
  clock?: Clock;
}

/** This daemon's own file, and in core the reading of the others. It never throws: a share that cannot be read holds nothing. */
export function createBuildShareBook(options: BuildShareOptions): BuildShareBook {
  const { repo, policy, log } = options;
  const clock = options.clock ?? systemClock;
  const dir = options.dir ?? join(defaultMemoryLedgerLocation().dir, BUILD_SHARE_SUBDIR);
  const instance = options.instance ?? defaultInstance(options.root).name;
  const file = `${instance.replace(/[^A-Za-z0-9._-]/g, "_") || "_"}.json`;
  const failed = new Set<string>();
  const fail = (op: string, error: unknown): void => {
    const reason = String((error as NodeJS.ErrnoException)?.code ?? error).slice(0, 160);
    if (failed.has(`${op}:${reason}`)) return;
    failed.add(`${op}:${reason}`);
    log("dispatch.product_share_error", { op, reason });
  };
  const readRow = (name: string): BuildShareRow | undefined => {
    try {
      const row = parsedRow(readFileSync(join(dir, name), "utf8"));
      if (row === undefined) fail("parse", name);
      return row;
    } catch (error) {
      // An absent file is a daemon that has built nothing yet. Any other failure is ledgered, and both mean no product waits.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail("read", error);
      return undefined;
    }
  };
  // A restart keeps the day's count.
  let starts = readRow(file)?.startedAt.map((at) => Date.parse(at)) ?? [];
  let waitingSinceMs: number | undefined;
  let publishedMs: number | undefined;
  const publish = (): void => {
    const now = clock.now();
    starts = starts.filter((at) => inWindow(at, now));
    publishedMs = now;
    try {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      const iso = (ms: number): string => fixedClock(ms).iso();
      const row: BuildShareRow = { schema: 1, instance, repo, publishedAt: iso(now), startedAt: starts.map(iso),
        waitingSince: waitingSinceMs === undefined ? null : iso(waitingSinceMs) };
      writeAtomic(join(dir, file), `${JSON.stringify(row)}\n`);
    } catch (error) {
      // The failure is ledgered and the build goes on: a share that cannot be written must never stop a build.
      fail("publish", error);
    }
  };
  const heldFrom = new Map<string, number>();
  const spent = new Set<string>();
  let spell: string | undefined;
  return {
    started() {
      starts.push(clock.now());
      waitingSinceMs = undefined;
      publish();
    },
    waiting(sinceMs) {
      const same = sinceMs === waitingSinceMs;
      waitingSinceMs = sinceMs;
      if (!same || (sinceMs !== undefined && clock.now() - (publishedMs ?? 0) >= REPUBLISH_MS)) publish();
    },
    hold(surface, openPrs) {
      if (buildShareRole(repo) !== "core" || openPrs === undefined || openPrs >= policy.belowOpenPrs) return undefined;
      const now = clock.now();
      let names: string[] = [];
      try {
        names = readdirSync(dir).filter((name) => name.endsWith(".json") && name !== file);
      } catch (error) {
        // An absent directory is a host where no daemon has built yet. Any other failure is ledgered, and core builds as before.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail("list", error);
      }
      const rows = names.flatMap((name) => readRow(name) ?? []);
      const coreBuilds = starts.filter((at) => inWindow(at, now)).length;
      const decide = () => decideProductShare({ openPrs, coreBuilds, rows, now, policy, spent });
      let hold = decide();
      while (hold !== undefined) {
        const key = waitKey(hold.waiting.repo, hold.waiting.since);
        const from = heldFrom.get(key) ?? now;
        heldFrom.set(key, from);
        if (now - from <= WAIT_HOLD_MAX_MS) {
          if (spell !== key) {
            log(PRODUCT_SHARE_HOLD_STEP, { surface, product: hold.waiting.repo, waiting_since: hold.waiting.since,
              product_builds: hold.productBuilds, core_builds: hold.coreBuilds, share: policy.share, open_pr_count: openPrs });
          }
          spell = key;
          return hold;
        }
        spent.add(key);
        log("dispatch.product_share_released", { product: hold.waiting.repo, waiting_since: hold.waiting.since, held_ms: now - from });
        hold = decide();
      }
      spell = undefined;
      return undefined;
    },
  };
}
