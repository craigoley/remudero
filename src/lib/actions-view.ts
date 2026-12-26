/**
 * `actions`: the actions page as ONE materialized body across instances (arch Phase 4 design §1.1, P4-T13,
 * W1-T5052).
 *
 * GET /v1/action-results reads the ledger union on the request. The projector keeps every
 * `external_effect.reconciled` row as a fact (P4-T03, #8384), across every rotation, so this view folds
 * those facts in the read-model worker and the page reads one body.
 *
 * AGREEMENT BY CONSTRUCTION: each instance's entry is {@link buildActionResultsProjection}, the very
 * function the route answers with, unfiltered, over the instance's reconciled facts in the order the
 * projector applied them. A row the route would reject as malformed makes this entry unavailable too.
 *
 * THE ROUTE'S WINDOW: the route's union reads only the rotations within {@link STATUS_BOARD_WINDOW_MS} of
 * the newest (at least {@link STATUS_BOARD_MIN_ROTATIONS}). No rotation retains a reconciled row, so each sits
 * in one file at or before its stamp: the view keeps the facts stamped after the newest rotation that window
 * leaves out, and the two read the same rows. A torn row is not seen here (the projector keeps no text of it),
 * so where the route answers `ledger-partial` this answers what it holds, and the shadow shows the diff.
 *
 * NO LEDGER YET (W1-T18755): a registered project has a store as soon as serve starts, before its first ledger row. The route
 * says `ledger-unavailable` while there is no live ledger file, so the entry does too.
 *
 * A newly applied reconciled fact, a ledger file that appears or goes, or a move of the window rebuilds the body: each tick reads the facts past
 * the last `seq` folded, on the fact table's primary key. Source: `ledger:<i>` per instance, `warming` while its
 * store is not open in this thread.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildActionResultsProjection, tornRowCouldBeExternalEffect, type ActionResultsEnvelope } from "./action-results.js";
import { EXTERNAL_EFFECT_RECONCILED_STEP } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { createLedgerRotationMemo, rotationWindowExcludedThroughMs, type LedgerRotationMemo } from "./ledger-union.js";
import type { ReadModelDb } from "./read-model-db.js";
import { readLedgerUnionBounded, STATUS_BOARD_MIN_ROTATIONS, STATUS_BOARD_WINDOW_MS, type LedgerLines } from "./status.js";
import type { ShadowLegacy } from "./view-shadow.js";
import type { ViewSource } from "./views.js";

export const ACTIONS_VIEW_NAME = "actions";
export const ACTIONS_VIEW_VERSION = 1;

export interface ActionsData {
  /** One entry per instance the worker projects, in its order: what GET /v1/action-results answers, unfiltered, over its ledger. */
  instances: Array<{ instance: string; results: ActionResultsEnvelope }>;
}

type Row = Record<string, unknown>;
/** `epoch` numbers each fold afresh, so a store rebuilt below `seq` is a new input even when its row count is not. */
type Fold = { seq: number; rows: Row[]; epoch: number };

export interface ActionsViewOptions<S extends { instance: string; newestTs: string | null; notInstalled?: true }> {
  instances: ReadonlyArray<{ name: string; ledgerDir: string }>;
  /** The worker's `ledger:<i>` source judge. */
  ledgerSource: (state: S, now: number) => ViewSource;
}

function withMeta(rows: Row[], present: boolean, torn = 0): LedgerLines {
  return Object.assign(rows, { torn, present }) as unknown as LedgerLines;
}

/** Folds the reconciled facts past `fold.seq`; a store whose facts were rebuilt below it is folded afresh. */
function foldFacts(folds: WeakMap<ReadModelDb, Fold>, db: ReadModelDb, nextEpoch: () => number): Fold {
  const max = Number(db.prepare("SELECT coalesce(max(seq), 0) AS m FROM fact").get()?.m);
  let fold = folds.get(db);
  if (!fold || max < fold.seq) folds.set(db, (fold = { seq: 0, rows: [], epoch: nextEpoch() }));
  if (max === fold.seq) return fold;
  const fresh = db.prepare("SELECT body FROM fact WHERE seq > ? AND seq <= ? AND step = ? ORDER BY seq").all(fold.seq, max, EXTERNAL_EFFECT_RECONCILED_STEP);
  fold.seq = max;
  for (const fact of fresh) fold.rows.push(JSON.parse(String(fact.body)) as Row);
  return fold;
}

/** The `actions` view as the read-model worker materializes it: one body, key `""`. */
export function createActionsView<S extends { instance: string; newestTs: string | null; notInstalled?: true }>(opts: ActionsViewOptions<S>): {
  name: string;
  version: number;
  materialize(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }> }): Array<{ key: string; data: ActionsData; sources: ViewSource[] }>;
  inputsFingerprint(ctx: { now: number; instances: ReadonlyArray<{ state: S; db?: ReadModelDb }> }): string;
  legacy(key: string, now: number, data: unknown): ShadowLegacy | undefined;
} {
  const byName = new Map(opts.instances.map((i) => [i.name, i]));
  const folds = new WeakMap<ReadModelDb, Fold>();
  /** Keyed by the very `data` object a body published: its build time and each instance's projector frontier. */
  const shown = new WeakMap<ActionsData, { builtMs: number; newestMs: Map<string, number>; written: ReadonlySet<string> }>();
  const legacyMemos = new Map<string, LedgerRotationMemo>();
  let body: ActionsData | undefined;
  let builtKey: string | undefined;
  let epochs = 0;
  /**
   * Everything the body is built from, as one key: per instance, whether its store is open and its live ledger file
   * is there, how many reconciled facts its fold holds (and which fold: a store rebuilt below it is folded afresh)
   * and the newest instant the route's rotation window leaves out. The body is rebuilt exactly when this key moves;
   * its `generatedAt` is the build's clock, and no field of it ages with the clock after that, so the clock is not an input.
   */
  const inputsOf = (instances: ReadonlyArray<{ state: S; db?: ReadModelDb }>) => {
    const slots = instances.filter(({ state }) => byName.has(state.instance));
    const after = new Map(slots.map(({ state }) => [state.instance, rotationWindowExcludedThroughMs(byName.get(state.instance)!.ledgerDir, STATUS_BOARD_WINDOW_MS, STATUS_BOARD_MIN_ROTATIONS)]));
    const written = new Set(slots.filter(({ state }) => existsSync(join(byName.get(state.instance)!.ledgerDir, LEDGER_FILENAME))).map(({ state }) => state.instance));
    const key = slots.map(({ state, db }) => {
      const fold = db ? foldFacts(folds, db, () => ++epochs) : undefined;
      return `${state.instance}=${fold ? `${fold.epoch}.${fold.rows.length}` : "-"}${written.has(state.instance) ? "" : "!"}>${after.get(state.instance)}`;
    }).join(";");
    return { slots, after, written, key };
  };

  return {
    name: ACTIONS_VIEW_NAME,
    version: ACTIONS_VIEW_VERSION,
    /**
     * W1-T11976: its inputs are its reconciled facts and its rotation window (see `inputsOf`), so a row of any other
     * step leaves the body skipped. Its only source is `ledger:<i>`, which a skip restamps.
     */
    inputsFingerprint: ({ instances }) => inputsOf(instances).key,
    materialize: ({ now, instances }) => {
      const { slots, after, written, key } = inputsOf(instances);
      if (body === undefined || key !== builtKey) {
        body = { instances: slots.map(({ state, db }) => {
          const fold = db ? folds.get(db) : undefined;
          return { instance: state.instance, results: buildActionResultsProjection(withMeta((fold?.rows ?? []).filter((row) => !(Date.parse(String(row.ts)) <= after.get(state.instance)!)), fold !== undefined && written.has(state.instance)), {}, () => now) };
        }) };
        shown.set(body, { builtMs: now, newestMs: new Map(slots.map(({ state }) => [state.instance, state.newestTs ? Date.parse(state.newestTs) : Number.NEGATIVE_INFINITY])), written });
        builtKey = key;
      }
      return [{ key: "", data: body, sources: slots.map(({ state, db }) => {
        const source = opts.ledgerSource(state, now);
        // W1-T18970: an instance that is not installed has no ledger on either side, so both answer `ledger-unavailable`
        // and the sample counts. Without a phase the source is a lasting state; once its ledger file is there, it is not.
        if (state.notInstalled && !written.has(state.instance)) {
          const { phase: _phase, ...lasting } = source;
          return { ...lasting, state: "unavailable" };
        }
        // W1-T18533: an instance this thread has no open store for answers `ledger-unavailable` while the route reads its
        // ledger, so its source says warming, whatever the projector's own state, and the shadow skips the sample.
        return db ? source : { ...source, state: "stale", phase: "warming", reason: `the ${state.instance} store is not open in this thread yet` };
      }) }];
    },
    /**
     * The shadow side: what GET /v1/action-results answers, read the route's way (the memoized ledger
     * union, torn rows classified as the route does) up to the projector's newest applied row at the build.
     */
    legacy: (_key, _now, data) => {
      const view = data as ActionsData;
      const built = shown.get(view);
      if (!built) return undefined;
      let moved: string | undefined;
      const instances = view.instances.map(({ instance }) => {
        // A built body names only this view's instances, each with its frontier recorded.
        const ledgerDir = byName.get(instance)!.ledgerDir;
        const newestMs = built.newestMs.get(instance)!;
        const memo = legacyMemos.get(instance) ?? createLedgerRotationMemo((rows) => rows.filter((row) => row.step === EXTERNAL_EFFECT_RECONCILED_STEP));
        legacyMemos.set(instance, memo);
        const pass = memo.pass({ parseMissing: true });
        let tornExternal = 0;
        const union = readLedgerUnionBounded(join(ledgerDir, LEDGER_FILENAME), { rotationRecords: pass.rotationRecords, onTorn: (raw) => void (tornRowCouldBeExternalEffect(raw) && (tornExternal += 1)) });
        pass.complete();
        // The ledger file can appear or go between the build and this read. The next build sees it, so this sample is not compared.
        if (built.written.has(instance) !== (union.present !== false)) moved = instance;
        const rows = union.filter((row) => row.step === EXTERNAL_EFFECT_RECONCILED_STEP && !(Date.parse(String(row.ts)) > newestMs));
        return { instance, results: buildActionResultsProjection(withMeta(rows, union.present !== false, union.torn ?? 0), {}, () => built.builtMs, tornExternal) };
      });
      return { data: { instances }, asOfMs: built.builtMs, ...(moved === undefined ? {} : { unready: `the ${moved} ledger file appeared or went after this body` }) };
    },
  };
}
