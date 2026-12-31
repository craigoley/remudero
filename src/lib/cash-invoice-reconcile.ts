import { createHash } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import { readFile as readFileAsync, readdir as readdirAsync, stat as statAsync } from "node:fs/promises";
import { basename, join } from "node:path";
import { cashDeploymentEndpoint, type Config } from "./config-schema.js";
import { appendLedger } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { readLedgerUnionRecords } from "./ledger-union.js";
import { spendRoleOf } from "./spend-rows.js";
import { CODEX_NOTIONAL_PRICES, isFoundryClaudeDeployment, OPENWEIGHT_PRICES, trueUpCashReservations, type CashDayTotal, type OpenWeightPrice } from "./worker-provider.js";

/**
 * W1-T10858: AN OPEN-WEIGHT ARM CANNOT LEAD A CASH ROW ON A LIST PRICE.
 *
 * The fleet prices every cash request from {@link OPENWEIGHT_PRICES}. This module compares one UTC day of those
 * metered figures with what Azure billed, read from an Azure Cost Management actual-cost export file. The daemon
 * holds data-plane keys only, so the bill reaches it as a file; nothing here calls Azure.
 *
 * THE BAND IS MEASURED, NEVER A CONSTANT. The acceptable divergence for a day is the largest divergence among that
 * same day's control deployments: the rows that carry `unbilledAzureOpenAi429` (the Azure OpenAI family, whose
 * billing is not disputed). A control counts only when it carried traffic, its receipts are complete, the export has
 * rows for it and every one of them names a meter this module knows. A day with no control decides nothing: every open-weight deployment is `unreconcilable`.
 *
 * A deployment with no traffic on the day stays `unreconcilable`, and so does one that was paid for but not counted. A reconciliation never sends a request to create
 * traffic.
 */

export const CASH_INVOICE_RECONCILED_STEP = "cash.invoice.reconciled" as const;
const CASH_INVOICE_RECONCILE_FAILED_STEP = "cash.invoice.reconcile_failed" as const;
/** Where the operator puts actual-cost export files, under the state directory. */
export const COST_EXPORTS_DIR = "cost-exports";

export type CashInvoiceMeter = "input" | "cached input" | "output";
const METERS: readonly CashInvoiceMeter[] = ["input", "cached input", "output"];

/**
 * The meter-name stem Azure gives a deployment's model, where it is not the deployment id itself. An export row
 * belongs to a deployment when its account matches the deployment's endpoint account and its normalised meter name
 * starts with the normalised stem. Read from the Azure Retail Prices API meter names (2026-10-27). A wrong or
 * missing stem matches no rows, and the deployment then reads `unreconcilable: no export rows`, never `reconciled`.
 */
const INVOICE_METER_STEMS: Readonly<Record<string, string | readonly string[]>> = {
  // GPT-6 meters read "6-luna LongCo ...", without "gpt" (W1-T14517); the deployment id still matches.
  "gpt-6-luna": ["gpt-6-luna", "6-luna"],
  // Read from Azure Cost Management on 2026-12-30: "6.1-sol ShortCo ...", "6.2-sol ShCo ..." and "61 terra ShortCo ...",
  // with no dot in terra's. gpt-6-sol was not billed, so its bare stem is still inferred from the luna meters.
  "gpt-6.2-sol": ["gpt-6.2-sol", "6.2-sol"],
  "gpt-6.1-sol": ["gpt-6.1-sol", "6.1-sol"],
  "gpt-6-sol": ["gpt-6-sol", "6-sol"],
  "gpt-6.1-terra": ["gpt-6.1-terra", "6.1-terra", "61-terra"],
  "DeepSeek-V4-Flash": "V4 Flash",
  "DeepSeek-V4.1-Flash": "V4.1 Flash",
  "Kimi-K2.6": "K2.6",
  // The cached meter reads "Kimi 3.1 Cached", without "Pro"; never "K3.1", which prefixes the Baseten meters.
  "Kimi-K3.1-Pro": "Kimi 3.1",
};

export interface CashInvoiceMeterFigure {
  meter: CashInvoiceMeter;
  meteredUsd: number;
  billedUsd: number;
  /** |billed - metered| / metered. `null` when something was billed and nothing was metered: unbounded. */
  divergence: number | null;
}

export interface CashInvoiceDeploymentFigures {
  deployment: string;
  /** True when the price row carries `unbilledAzureOpenAi429`: a control, never verdicted. */
  control: boolean;
  receipts: number;
  /** Receipts whose token counts are partial, or whose long-context share is not recorded. */
  incompleteReceipts: number;
  exportRows: number;
  /** Billed dollars on rows under this deployment's stem whose meter name names no meter. */
  unclassifiedUsd: number;
  meters: CashInvoiceMeterFigure[];
  /** Present when the figures come from the day's paid requests: `receipts` then counts requests, and this is how many
   *  more had no answer about their cost. */
  heldRequests?: number;
  /** Present when the day's paid requests were not used as the metered figure: how many of them there were. */
  uncountedRequests?: number;
}

export type CashInvoiceVerdict =
  | { verdict: "reconciled" }
  | { verdict: "diverged"; meter: CashInvoiceMeter; meteredUsd: number; billedUsd: number; divergence: number | null }
  | { verdict: "unreconcilable"; reason: "no traffic" | "not counted" | "no control" | "no export rows" | "incomplete receipts" | "unclassified meter" };

export type CashInvoiceDeploymentVerdict = CashInvoiceDeploymentFigures & CashInvoiceVerdict;

export interface CashInvoiceReconciliation {
  day: string;
  /** The largest control divergence of the day; `null` when no control qualified. */
  band: number | null;
  controls: CashInvoiceDeploymentFigures[];
  verdicts: CashInvoiceDeploymentVerdict[];
  /** Export rows on the day that no priced deployment claimed, or whose meter is neither input, cached nor output. */
  unattributedExportRows: number;
}

export interface CashInvoiceInput {
  /** The UTC day, YYYY-MM-DD. */
  day: string;
  /** Ledger rows; only produced cash receipts stamped on `day` are read. */
  receipts: readonly Record<string, unknown>[];
  /** The Azure Cost Management actual-cost export, CSV text. */
  exportCsv: string;
  /** Deployment to Azure account name (the endpoint's first host label). A deployment not named here is matched on
   *  its meter name alone. */
  accounts?: Readonly<Record<string, string>>;
  /** W1-T20107: every request the day paid for, per deployment, whatever became of its run. A deployment whose total is
   *  whole is metered from it; the others are metered from `receipts`. */
  paid?: Readonly<Record<string, CashDayTotal>>;
  prices?: Readonly<Record<string, OpenWeightPrice>>;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const normalise = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const finite = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/** RFC 4180 rows: quoted fields, doubled quotes, CRLF or LF. A leading byte-order mark is dropped. */
function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (quoted) {
      if (c === "\"" && body[i + 1] === "\"") { field += "\""; i++; }
      else if (c === "\"") quoted = false;
      else field += c;
    } else if (c === "\"") quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && body[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((cell) => cell !== "")) rows.push(row);
  return rows;
}

interface ExportRow { day: string; account: string; meterName: string; costUsd: number }

/** The export's own day for a row: ISO `YYYY-MM-DD...` or US `MM/DD/YYYY`. */
function exportDay(raw: string): string | undefined {
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(raw.trim());
  return us ? `${us[3]}-${us[1]!.padStart(2, "0")}-${us[2]!.padStart(2, "0")}` : undefined;
}

/** Parse an actual-cost export. Refuses, by name, a file without the columns it needs or billed in another
 *  currency than US dollars, because the price table is in US dollars. */
function parseCostExport(text: string): ExportRow[] {
  const [header, ...body] = csvRows(text);
  if (!header) throw new Error("cost export is empty");
  const names = header.map((name) => name.trim().toLowerCase());
  const column = (...candidates: string[]): number => {
    for (const candidate of candidates) { const at = names.indexOf(candidate); if (at >= 0) return at; }
    return -1;
  };
  const date = column("date", "usagedate", "usagedatetime");
  const resource = column("resourceid", "instanceid", "instancename");
  const meter = column("metername");
  const usd = column("costinusd");
  const billing = column("costinbillingcurrency", "pretaxcost", "cost");
  const currency = column("billingcurrency", "billingcurrencycode", "currency");
  const missing = [date < 0 ? "Date" : "", resource < 0 ? "ResourceId" : "", meter < 0 ? "MeterName" : "",
    usd < 0 && billing < 0 ? "CostInUsd or CostInBillingCurrency" : ""].filter(Boolean);
  if (missing.length > 0) throw new Error(`cost export lacks the column(s) ${missing.join(", ")}`);
  return body.map((cells, index) => {
    const day = exportDay(cells[date] ?? "");
    if (!day) throw new Error(`cost export row ${index + 2} has an unreadable date ${JSON.stringify(cells[date] ?? "")}`);
    if (usd < 0 && currency >= 0 && (cells[currency] ?? "").trim() !== "" && (cells[currency] ?? "").trim().toUpperCase() !== "USD")
      throw new Error(`cost export row ${index + 2} is billed in ${cells[currency]}, not USD, and has no CostInUsd column`);
    const cost = Number((cells[usd >= 0 ? usd : billing] ?? "").trim());
    if (!Number.isFinite(cost)) throw new Error(`cost export row ${index + 2} has an unreadable cost`);
    const id = (cells[resource] ?? "").trim();
    return { day, account: (/\/accounts\/([^/]+)/i.exec(id)?.[1] ?? id.split("/").pop() ?? "").toLowerCase(),
      meterName: cells[meter] ?? "", costUsd: cost };
  });
}

/** Azure abbreviates output as "Opt" ("outpt" for GPT-5 nano, whose input is "Inpt"), cached input as "Cd Inp" and a
 *  cache write as "Cd Wr". A write is input, as {@link meteredRow} meters it. */
function meterOf(meterName: string): CashInvoiceMeter | undefined {
  const ordered = normalise(meterName).split(" ");
  const words = new Set(ordered);
  const cd = (...next: string[]): boolean => ordered.some((word, at) => word === "cd" && next.includes(ordered[at + 1] ?? ""));
  if (cd("wr", "write")) return "input";
  if (cd("inp", "input") || words.has("cached") || words.has("cache") || words.has("cchd")) return "cached input";
  if (words.has("opt") || words.has("outp") || words.has("outpt") || words.has("output") || words.has("out")) return "output";
  if (words.has("inp") || words.has("inpt") || words.has("input") || words.has("in")) return "input";
  return undefined;
}

type MeteredUsd = Record<CashInvoiceMeter, number>;

/** `tokens` priced at one rate, split by meter. Cached tokens go to the input meter when the row prices no separate
 *  cached rate; cache writes are input. */
function meteredAt(deployment: string, rate: OpenWeightPrice | NonNullable<OpenWeightPrice["longContext"]>, cachedRate: number | undefined,
  tokens: Record<string, unknown>): MeteredUsd {
  const { uncached, cached, written } = promptOf(deployment, tokens);
  return {
    input: (uncached * rate.inputUsdPerMillion + written * (rate.cacheWriteUsdPerMillion ?? rate.inputUsdPerMillion) +
      (cachedRate === undefined ? cached * rate.inputUsdPerMillion : 0)) / 1_000_000,
    "cached input": cachedRate === undefined ? 0 : cached * cachedRate / 1_000_000,
    output: finite(tokens.output) * rate.outputUsdPerMillion / 1_000_000,
  };
}

/** Foundry Claude reports uncached input apart from cache reads and writes; the chat adapters include both in it. */
function promptOf(deployment: string, tokens: Record<string, unknown>): { uncached: number; cached: number; written: number } {
  const input = finite(tokens.input), cached = finite(tokens.cacheRead), written = finite(tokens.cacheCreation);
  return { uncached: isFoundryClaudeDeployment(deployment) ? input : Math.max(0, input - cached - written), cached, written };
}

/** How many requests one receipt adds up; 1 when the row does not say. */
function requestsOf(row: Record<string, unknown>): number {
  return Array.isArray(row.request_efforts)
    ? row.request_efforts.reduce((total: number, entry: { requests?: unknown } | null) => total + finite(entry?.requests), 0)
    : typeof row.num_turns === "number" ? row.num_turns : 1;
}

/** The metered dollars of one receipt row, split by meter. Azure picks the long-context rate per request (W1-T20106), so
 *  a receipt of several requests is priced from its own `tokens.longContext` count, never from its total.
 *  `tierUnknown` marks one that passes the line in total and carries no such count: it is priced at the base rate and
 *  must not be judged. */
function meteredRow(deployment: string, price: OpenWeightPrice, row: Record<string, unknown>): { usd: MeteredUsd; tierUnknown: boolean } {
  const tokens = row.tokens as Record<string, unknown>;
  const { longContext } = price;
  const base = (of: Record<string, unknown>): MeteredUsd => meteredAt(deployment, price, price.cachedInputUsdPerMillion, of);
  if (!longContext) return { usd: base(tokens), tierUnknown: false };
  const long = (of: Record<string, unknown>): MeteredUsd =>
    meteredAt(deployment, longContext, longContext.cachedInputUsdPerMillion ?? price.cachedInputUsdPerMillion, of);
  if (longContext.thresholdInputTokens < 0) return { usd: long(tokens), tierUnknown: false };
  const { uncached, cached, written } = promptOf(deployment, tokens);
  if (uncached + cached + written <= longContext.thresholdInputTokens) return { usd: base(tokens), tierUnknown: false };
  if (tokens.longContext !== null && typeof tokens.longContext === "object") {
    const above = tokens.longContext as Record<string, unknown>;
    const rest = Object.fromEntries((["input", "output", "cacheRead", "cacheCreation"] as const)
      .map((key) => [key, Math.max(0, finite(tokens[key]) - finite(above[key]))]));
    const [a, b] = [long(above), base(rest)];
    return { usd: { input: a.input + b.input, "cached input": a["cached input"] + b["cached input"], output: a.output + b.output }, tierUnknown: false };
  }
  return requestsOf(row) > 1 ? { usd: base(tokens), tierUnknown: true } : { usd: long(tokens), tierUnknown: false };
}

/** A produced cash receipt row: the unit the reconciler meters. */
function cashReceipt(row: Record<string, unknown>): boolean {
  return row.provider === "cash" && typeof row.model === "string" && spendRoleOf(row) === "produced" &&
    row.tokens !== null && typeof row.tokens === "object";
}

export function reconcileCashInvoice(input: CashInvoiceInput): CashInvoiceReconciliation {
  if (!DAY.test(input.day)) throw new Error(`reconcile day must be YYYY-MM-DD, got ${JSON.stringify(input.day)}`);
  // gpt-6-sol has no cash price row. It is walked as a control, so its billed rows are claimed and it is never verdicted.
  const prices: Readonly<Record<string, OpenWeightPrice>> = input.prices ?? {
    "gpt-6-sol": { ...CODEX_NOTIONAL_PRICES["gpt-6-sol"]!, unbilledAzureOpenAi429: true }, ...OPENWEIGHT_PRICES,
  };
  const exported = parseCostExport(input.exportCsv).filter((row) => row.day === input.day);
  const claimed = new Set<ExportRow>();
  const figures = Object.keys(prices).sort().map((deployment): CashInvoiceDeploymentFigures => {
    const price = prices[deployment]!;
    const metered: Record<CashInvoiceMeter, number> = { input: 0, "cached input": 0, output: 0 };
    const billed: Record<CashInvoiceMeter, number> = { input: 0, "cached input": 0, output: 0 };
    let receipts = 0;
    let incompleteReceipts = 0;
    const total = input.paid !== undefined && Object.hasOwn(input.paid, deployment) ? input.paid[deployment]! : undefined;
    const paid = total !== undefined && total.unmetered === 0 && total.requests > 0 ? total : undefined;
    if (paid) {
      receipts = paid.requests;
      Object.assign(metered, meteredRow(deployment, price, { num_turns: paid.requests, tokens: paid.tokens }).usd);
    }
    for (const row of paid ? [] : input.receipts) {
      if (row.model !== deployment || !cashReceipt(row) || String(row.ts ?? "").slice(0, 10) !== input.day) continue;
      receipts++;
      const { usd, tierUnknown } = meteredRow(deployment, price, row);
      if (tierUnknown || row.token_usage_state === "partial" || row.token_usage_state === "unavailable") incompleteReceipts++;
      for (const meter of METERS) metered[meter] += usd[meter];
    }
    const stems = [INVOICE_METER_STEMS[deployment] ?? deployment].flat().map(normalise);
    const account = input.accounts?.[deployment]?.toLowerCase();
    let exportRows = 0;
    let unclassifiedUsd = 0;
    for (const row of exported) {
      const name = normalise(row.meterName);
      if (!stems.some((stem) => name === stem || name.startsWith(`${stem} `)) || (account !== undefined && row.account !== account)) continue;
      const meter = meterOf(row.meterName);
      // Left unclaimed: it stays in `unattributedExportRows` and never counts toward `exportRows`.
      if (!meter) { unclassifiedUsd += row.costUsd; continue; }
      claimed.add(row);
      exportRows++;
      billed[meter] += row.costUsd;
    }
    const meters = METERS.filter((meter) => metered[meter] > 0 || billed[meter] > 0).map((meter) => ({
      meter, meteredUsd: metered[meter], billedUsd: billed[meter],
      divergence: metered[meter] > 0 ? Math.abs(billed[meter] - metered[meter]) / metered[meter] : null,
    }));
    return { deployment, control: price.unbilledAzureOpenAi429 === true, receipts, incompleteReceipts, exportRows, unclassifiedUsd, meters,
      ...(paid ? { heldRequests: paid.held } : total ? { uncountedRequests: total.requests + total.unmetered + total.held } : {}) };
  });
  const traffic = (f: CashInvoiceDeploymentFigures): boolean => f.meters.some((m) => m.meteredUsd > 0);
  const controls = figures.filter((f) => f.control && traffic(f) && f.incompleteReceipts === 0 && f.exportRows > 0);
  // Only metered meters set the band: a control meter billed with nothing metered has no ratio to offer.
  // A control with unplaced dollars has a known hole in its bill, and the hole would widen the band for every other row.
  const spreads = controls.filter((f) => f.unclassifiedUsd === 0).flatMap((f) => f.meters.flatMap((m) => m.divergence === null ? [] : [m.divergence]));
  const band = spreads.length > 0 ? Math.max(...spreads) : null;
  const verdicts = figures.filter((f) => !f.control).map((f): CashInvoiceDeploymentVerdict => {
    if (f.unclassifiedUsd !== 0) return { ...f, verdict: "unreconcilable", reason: "unclassified meter" };
    // Azure billed it, or the day's paid requests name it: the traffic is real and core's own count of it is missing.
    if (!traffic(f)) return { ...f, verdict: "unreconcilable",
      reason: (f.uncountedRequests ?? 0) > 0 || f.meters.some((m) => m.billedUsd > 0) ? "not counted" : "no traffic" };
    if (f.incompleteReceipts > 0) return { ...f, verdict: "unreconcilable", reason: "incomplete receipts" };
    if (f.exportRows === 0) return { ...f, verdict: "unreconcilable", reason: "no export rows" };
    if (band === null) return { ...f, verdict: "unreconcilable", reason: "no control" };
    const worst = [...f.meters].sort((a, b) => (b.divergence ?? Infinity) - (a.divergence ?? Infinity))[0]!;
    if (worst.divergence === null || worst.divergence > band)
      return { ...f, verdict: "diverged", meter: worst.meter, meteredUsd: worst.meteredUsd, billedUsd: worst.billedUsd, divergence: worst.divergence };
    return { ...f, verdict: "reconciled" };
  });
  return { day: input.day, band, controls, verdicts, unattributedExportRows: exported.filter((row) => !claimed.has(row)).length };
}

/** The produced cash receipts from the day's start onward; the reconciler keeps the day itself. Refuses an
 *  incomplete ledger union, because a missing rotation would read as missing traffic. */
export async function readCashInvoiceReceipts(stateDir: string, day: string): Promise<Record<string, unknown>[]> {
  if (!DAY.test(day)) throw new Error(`reconcile day must be YYYY-MM-DD, got ${JSON.stringify(day)}`);
  const unread: string[] = [];
  const rows = await readLedgerUnionRecords(stateDir, { since: `${day}T00:00:00.000Z`,
    where: (row) => cashReceipt(row) && String(row.ts ?? "").slice(0, 10) === day,
    onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path),
    onUnreadDirectory: (path) => unread.push(path) });
  if (unread.length > 0) throw new Error(`cash receipts ledger unreadable: ${unread.join(", ")}`);
  return rows;
}

/** The same fail-closed receipt view, streamed through the daemon's async ledger reader. */
export async function readCashInvoiceReceiptsAsync(stateDir: string, day: string): Promise<Record<string, unknown>[]> {
  if (!DAY.test(day)) throw new Error(`reconcile day must be YYYY-MM-DD, got ${JSON.stringify(day)}`);
  const unread: string[] = [];
  const rows = await readLedgerUnionRecords(stateDir, { since: `${day}T00:00:00.000Z`,
    where: (row) => cashReceipt(row) && String(row.ts ?? "").slice(0, 10) === day,
    onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path),
    onUnreadDirectory: (path) => unread.push(path) });
  if (unread.length > 0) throw new Error(`cash receipts ledger unreadable: ${unread.join(", ")}`);
  return rows;
}

/** Each priced deployment's Azure account name, from the first host label of its configured cash endpoint. */
export function cashInvoiceAccounts(config: Pick<Config, "workerProviders">): Record<string, string> {
  const accounts: Record<string, string> = {};
  for (const deployment of Object.keys(OPENWEIGHT_PRICES)) {
    const endpoint = cashDeploymentEndpoint(config, deployment);
    if (endpoint === undefined) continue;
    let host: string;
    try { host = new URL(endpoint).hostname; }
    catch {
      // A malformed endpoint names no account; the deployment is then matched on its meter name alone.
      continue;
    }
    accounts[deployment] = host.split(".")[0]!;
  }
  return accounts;
}

export function costExportDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** One `cash.invoice.reconciled` row per open-weight deployment and day. */
export function recordCashInvoiceVerdicts(stateDir: string, result: CashInvoiceReconciliation,
  source: Pick<CostExportSource, "path" | "digest">, runId: string): void {
  for (const verdict of result.verdicts) {
    appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: runId, task_id: `cash-invoice-${result.day}`,
      step: CASH_INVOICE_RECONCILED_STEP, day: result.day, deployment: verdict.deployment, verdict,
      band: result.band, controls: result.controls, unattributed_export_rows: result.unattributedExportRows,
      export_file: source.path, export_digest: source.digest });
    for (const change of trueUpCashReservations(stateDir, result.day, verdict)) {
      appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: runId, task_id: `cash-invoice-${result.day}`,
        step: "cash.reservation.trued_up", request_id: change.requestId, deployment: verdict.deployment,
        day: result.day, reserved_usd: change.reservedUsd, settled_usd: change.settledUsd, verdict,
        export_file: source.path, export_digest: source.digest });
    }
  }
}

export function recordCashInvoiceFailure(stateDir: string, day: string, source: Pick<CostExportSource, "path" | "digest">, runId: string, error: unknown): void {
  appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: runId, task_id: `cash-invoice-${day}`,
    step: CASH_INVOICE_RECONCILE_FAILED_STEP, day, export_file: source.path, export_digest: source.digest,
    reason: error instanceof Error ? error.message : String(error) });
}

export interface CostExportSource { path: string; digest: string; text: string }
export type CostExportCandidate = CostExportSource & ({ day: string } | { refused: string });

/** A month's last day has no later day in its own file. The copy job (deploy/cost-export-copy.sh) gives this name to a
 *  file that Azure wrote more than a day after the month in the name ended, so the file's newest day is whole. */
const WHOLE_MONTH = /^whole-month-(\d{4})(\d{2})(\d{2})_/;

/** Azure writes the daily export in the middle of a day, so the file's own newest day holds only part of that day's bill, also
 *  after midnight. It is never judged; the next file is. A {@link WHOLE_MONTH} file is judged for its month's last day
 *  only, and only when that is its newest day. */
function completeDayOf(path: string, days: readonly string[], today: string): string | undefined {
  const ordered = [...new Set(days)].sort();
  const last = ordered.pop();
  const monthEnd = WHOLE_MONTH.exec(basename(path))?.slice(1).join("-");
  if (monthEnd !== undefined) return last === monthEnd && last < today ? last : undefined;
  return last === undefined ? undefined : ordered.filter((day) => day < today).pop();
}

/** The files to look at, in order: the newest daily one, then the newest whole month. */
function exportFiles(files: readonly { path: string; mtimeMs: number }[]): string[] {
  const newest = [...files].sort((a, b) => b.mtimeMs - a.mtimeMs || b.path.localeCompare(a.path));
  const whole = (file: { path: string }): boolean => WHOLE_MONTH.test(basename(file.path));
  return [newest.find((file) => !whole(file)), newest.find(whole)].flatMap((file) => file === undefined ? [] : [file.path]);
}

/** What one file still has to give, or `undefined` when its day was reconciled or its refusal was recorded. */
function exportCandidate(path: string, text: string, today: string, history: readonly Record<string, unknown>[]): CostExportCandidate | undefined {
  const digest = costExportDigest(text);
  const seen = history.filter((row) => row.export_digest === digest);
  let days: string[];
  try { days = parseCostExport(text).map((row) => row.day); }
  catch (error) {
    if (seen.some((row) => row.step === CASH_INVOICE_RECONCILE_FAILED_STEP)) return undefined;
    return { path, digest, text, refused: error instanceof Error ? error.message : String(error) };
  }
  const day = completeDayOf(path, days, today);
  if (day === undefined || seen.some((row) => row.day === day)) return undefined;
  return { path, digest, text, day };
}

/**
 * The measurement cadence's input: the newest `.csv` under `<state>/cost-exports/` (by modification time), and the
 * newest UTC day in it before `today` that the file holds whole ({@link completeDayOf}); when that file has nothing left,
 * the newest whole month. `undefined` when there is no directory or file, when no file has such a day, or when that day
 * and file were already reconciled; so each day and file runs once. A file the parser refuses comes back once as
 * `refused`, so the cadence ledgers why, and is not read again until it changes.
 */
export async function newestCostExport(stateDir: string, today: string, read: (path: string) => string): Promise<CostExportCandidate | undefined> {
  const dir = join(stateDir, COST_EXPORTS_DIR);
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.toLowerCase().endsWith(".csv"))
    .map((name) => join(dir, name)).map((path) => ({ path, stat: statSync(path) })).filter((file) => file.stat.isFile());
  const paths = exportFiles(files.map(({ path, stat }) => ({ path, mtimeMs: stat.mtimeMs })));
  if (paths.length === 0) return undefined;
  const history = await readLedgerUnionRecords(stateDir, { step: [CASH_INVOICE_RECONCILED_STEP, CASH_INVOICE_RECONCILE_FAILED_STEP] });
  for (const path of paths) {
    const found = exportCandidate(path, read(path), today, history);
    if (found) return found;
  }
  return undefined;
}

/** The daemon-loop variant of {@link newestCostExport}; directory, export and ledger reads are asynchronous. */
export async function newestCostExportAsync(stateDir: string, today: string): Promise<CostExportCandidate | undefined> {
  const dir = join(stateDir, COST_EXPORTS_DIR);
  let names: string[];
  try { names = await csvPaths(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const files = (await Promise.all(names.map(async (path) => ({ path, stat: await statAsync(path) })))).filter((file) => file.stat.isFile());
  const paths = exportFiles(files.map(({ path, stat }) => ({ path, mtimeMs: stat.mtimeMs })));
  if (paths.length === 0) return undefined;
  const unread: string[] = [];
  const history = (await readLedgerUnionRecords(stateDir, { step: [CASH_INVOICE_RECONCILED_STEP, CASH_INVOICE_RECONCILE_FAILED_STEP],
    onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path),
    onUnreadDirectory: (path) => unread.push(path) }));
  if (unread.length > 0) throw new Error(`cash invoice history ledger unreadable: ${unread.join(", ")}`);
  for (const path of paths) {
    const found = exportCandidate(path, await readFileAsync(path, "utf8"), today, history);
    if (found) return found;
  }
  return undefined;
}

async function csvPaths(dir: string): Promise<string[]> {
  const paths: string[] = [];
  const entries = await readdirAsync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) paths.push(...await csvPaths(path));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".csv")) paths.push(path);
  }
  return paths;
}

export interface InvoiceVerdictRead {
  /** False when a ledger rotation could not be read; every open-weight arm is then not eligible to lead. */
  ok: boolean;
  unread: string[];
  /** Each deployment's newest `cash.invoice.reconciled` row, by day and then by write time. */
  newest: Map<string, Record<string, unknown>>;
}

export async function readNewestInvoiceVerdicts(stateDir: string): Promise<InvoiceVerdictRead> {
  const unread: string[] = [];
  const rows = await readLedgerUnionRecords(stateDir, { step: CASH_INVOICE_RECONCILED_STEP,
    onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path),
    onUnreadDirectory: (path) => unread.push(path) });
  const newest = new Map<string, Record<string, unknown>>();
  const order = (row: Record<string, unknown>): string => `${String(row.day ?? "")} ${String(row.ts ?? "")}`;
  for (const row of rows) {
    if (typeof row.deployment !== "string") continue;
    const prior = newest.get(row.deployment);
    if (prior === undefined || order(row) >= order(prior)) newest.set(row.deployment, row);
  }
  return { ok: unread.length === 0, unread, newest };
}

/** Async variant for the daemon cadence's deployment bake-off. */
export async function readNewestInvoiceVerdictsAsync(stateDir: string): Promise<InvoiceVerdictRead> {
  const unread: string[] = [];
  const rows = await readLedgerUnionRecords(stateDir, { step: CASH_INVOICE_RECONCILED_STEP,
    onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path),
    onUnreadDirectory: (path) => unread.push(path) });
  const newest = new Map<string, Record<string, unknown>>();
  const order = (row: Record<string, unknown>): string => `${String(row.day ?? "")} ${String(row.ts ?? "")}`;
  for (const row of rows) {
    if (typeof row.deployment !== "string") continue;
    const prior = newest.get(row.deployment);
    if (prior === undefined || order(row) >= order(prior)) newest.set(row.deployment, row);
  }
  return { ok: unread.length === 0, unread, newest };
}

/** An arm is open-weight when its deployment's price row does not carry `unbilledAzureOpenAi429`. */
function isOpenWeightArm(model: string, prices: Readonly<Record<string, OpenWeightPrice>> = OPENWEIGHT_PRICES): boolean {
  return prices[model]?.unbilledAzureOpenAi429 !== true;
}

const percent = (value: unknown): string => typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "unbounded (billed with nothing metered)";
const usd = (value: unknown): string => typeof value === "number" ? `$${value.toFixed(4)}` : "unknown";

function verdictText(row: Record<string, unknown> | undefined): { eligible: boolean; text: string } {
  const verdict = row?.verdict as (CashInvoiceVerdict & Partial<CashInvoiceDeploymentFigures>) | undefined;
  if (!row || !verdict) return { eligible: false, text: "no invoice verdict yet" };
  const day = String(row.day);
  if (verdict.verdict === "reconciled") {
    const worst = Math.max(0, ...(verdict.meters ?? []).map((m) => m.divergence ?? 0));
    return { eligible: true, text: `reconciled on ${day}: largest divergence ${percent(worst)} inside the control band ${percent(row.band)}` };
  }
  if (verdict.verdict === "diverged") {
    return { eligible: false, text: `diverged on ${day}: ${verdict.meter} metered ${usd(verdict.meteredUsd)}, billed ${usd(verdict.billedUsd)}, ` +
      `divergence ${percent(verdict.divergence)} outside the control band ${percent(row.band)}` };
  }
  return { eligible: false, text: `unreconcilable on ${day}: ${verdict.reason}` };
}

/**
 * The bake-off proposal's lead-eligibility lines. An open-weight cash arm is "not eligible to lead" unless its
 * deployment's newest invoice verdict is `reconciled`; each line states the verdict and its figures. Ranking and
 * routing are not changed. Empty when no open-weight cash arm ran.
 */
export function invoiceLeadEligibility(rows: readonly { candidate: string; label: string; billing: string; status?: string }[],
  verdicts: InvoiceVerdictRead): string {
  const lines = rows.filter((row) => row.billing === "cash" && row.status !== "capacity_shortfall").flatMap((row) => {
    if (!row.candidate.startsWith("cash:")) return [];
    const model = row.candidate.slice("cash:".length, row.candidate.lastIndexOf(":"));
    if (!isOpenWeightArm(model)) return [];
    const state = verdicts.ok ? verdictText(verdicts.newest.get(model))
      : { eligible: false, text: `invoice verdicts unreadable (${verdicts.unread.join(", ")})` };
    return [`- ${state.eligible ? "eligible to lead" : "not eligible to lead"}: ${row.label} — ${state.text}`];
  });
  if (lines.length === 0) return "";
  return ["Lead eligibility: an open-weight arm leads a cash row only after its newest invoice verdict is reconciled (W1-T10858).", ...lines].join("\n");
}
