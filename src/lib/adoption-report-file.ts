// The adoption report's two long lists live in a state file; the log's measurement row carries counts (W1-T20148).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "./fs-race-safe.js";

/** The two lists, by the verb whose value holds each: what the row counts instead. */
interface AdoptionReportLists {
  findings: ReadonlyArray<{ shape: string }>;
}
interface AdoptionMintLists {
  excludedMechanisms: readonly string[];
}

/** The newest run's full report and mint result, replaced whole by each run. */
export function adoptionReportPath(stateDir: string): string {
  return join(stateDir, "adoption-report-latest.json");
}

/** Store both lists. False when the file could not be written: the row then keeps the lists itself. */
export function storeAdoptionReport(
  stateDir: string,
  ts: string,
  adoptionReport: AdoptionReportLists,
  adoptionMint: AdoptionMintLists,
): boolean {
  try {
    writeAtomic(adoptionReportPath(stateDir), `${JSON.stringify({ ts, adoptionReport, adoptionMint })}\n`);
    return true;
  } catch {
    return false; // deliberate: the caller leaves both lists on the log row, so nothing is lost
  }
}

/** The row's form of a stored verb: each list as its count, named as a summary names it, and the findings per shape. */
export function countedAdoptionValue(key: string, value: unknown): unknown {
  if (key === "adoptionReport") {
    const { findings, ...rest } = value as AdoptionReportLists;
    const findingsByShape: Record<string, number> = {};
    for (const { shape } of findings) findingsByShape[shape] = (findingsByShape[shape] ?? 0) + 1;
    return { ...rest, findingsCount: findings.length, findingsByShape };
  }
  if (key === "adoptionMint") {
    const { excludedMechanisms, ...rest } = value as AdoptionMintLists;
    return { ...rest, excludedMechanismsCount: excludedMechanisms.length };
  }
  return value;
}

/** The full report behind a counted row value; undefined when the row carries the list itself or no file can be read. */
export function storedAdoptionValue(stateDir: string, verb: string, rowValue: unknown): { ts: string; value: unknown } | undefined {
  const count = verb === "adoptionReport" ? "findingsCount" : verb === "adoptionMint" ? "excludedMechanismsCount" : undefined;
  if (count === undefined || typeof rowValue !== "object" || rowValue === null || !(count in rowValue)) return undefined;
  try {
    const stored = JSON.parse(readFileSync(adoptionReportPath(stateDir), "utf8")) as Record<string, unknown>;
    return typeof stored.ts === "string" && stored[verb] !== undefined ? { ts: stored.ts, value: stored[verb] } : undefined;
  } catch {
    return undefined; // deliberate: with no readable file the answer is the row's own counts
  }
}
