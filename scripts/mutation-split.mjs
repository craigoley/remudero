#!/usr/bin/env node
// W1-T15950: where mutation-ratchet's two parallel halves split the mutated file.
//
// Stryker keeps a mutant only when a `--mutate file:start-end` range wholly contains it, so a split line
// that a mutant spans drops that mutant from both halves. A fixed line rots the moment the file above it
// changes (review of #21633: one added line moved a function across line 327 and lost a mutant). This
// script reads the file as it is, places every mutant with Stryker's own instrumenter (the same one
// `npx stryker run` uses), and picks the line that no mutant spans and that balances the halves best.
// Both halves run it on the same tree, so they agree; mutation-ratchet's merge step still checks the
// merged count against Stryker's whole-file count and fails closed.
//
// CLI: node scripts/mutation-split.mjs <file>  ->  GitHub output lines `line=`, `first=`, `second=`, `total=`.
//      node scripts/mutation-split.mjs --config stryker.conf.json  ->  the same, for the config's one mutated file, plus `file=`.
//      node scripts/mutation-split.mjs --merge <first.json> <second.json> <first-range> <second-range> <total> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { createInstrumenter } from "@stryker-mutator/instrumenter";
import { commonTokens } from "@stryker-mutator/api/plugin";
import { createInjector } from "typed-inject";
import { isMainModule } from "./lib/argv.mjs";

const SILENT = {
  isTraceEnabled: () => false, isDebugEnabled: () => false, isInfoEnabled: () => false,
  isWarnEnabled: () => false, isErrorEnabled: () => false, isFatalEnabled: () => false,
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

/** Every mutant Stryker would place in `source`, as 1-based [startLine, endLine] spans. */
export async function mutantSpans(fileName, source, excludedMutations = []) {
  const injector = createInjector()
    .provideValue(commonTokens.logger, SILENT)
    .provideValue(commonTokens.getLogger, () => SILENT)
    .provideValue(commonTokens.options, { disableTypeChecks: false, mutator: { plugins: null, excludedMutations } });
  const { mutants } = await createInstrumenter(injector).instrument(
    [{ name: fileName, content: source, mutate: true }],
    { plugins: null, excludedMutations, ignorers: [] },
  );
  return mutants.map((m) => [m.location.start.line + 1, m.location.end.line + 1]);
}

/** The line L (first half 1..L, second half L+1..) that no span crosses and that best balances the halves. */
export function chooseSplit(spans, lineCount) {
  if (spans.length < 2) throw new Error(`mutation-split: ${spans.length} mutant(s) — nothing to split`);
  let best = null;
  for (let line = 1; line < lineCount; line++) {
    if (spans.some(([start, end]) => start <= line && end > line)) continue;
    const first = spans.filter(([, end]) => end <= line).length;
    if (first === 0 || first === spans.length) continue;
    const imbalance = Math.abs(spans.length - 2 * first);
    if (best === null || imbalance < best.imbalance) best = { line, first, second: spans.length - first, imbalance };
  }
  if (best === null) throw new Error("mutation-split: no line separates the mutants into two non-empty halves");
  return { line: best.line, first: best.first, second: best.second, total: spans.length };
}

/**
 * The one file a Stryker config mutates. The two halves split ONE file by line range, so a `mutate` set of any other
 * shape (several files, a glob, a range of its own) cannot be split this way: refuse it, and the job fails closed
 * instead of mutating part of the configured set (review of #21633).
 */
export function mutatedFile(config) {
  const mutate = config?.mutate;
  if (!Array.isArray(mutate) || mutate.length !== 1 || typeof mutate[0] !== "string" || /[*?{}[\]!:]/.test(mutate[0])) {
    throw new Error(`mutation-split: stryker.conf.json's mutate must name exactly one file to split, got ${JSON.stringify(mutate)}`);
  }
  return mutate[0];
}

/** Parse a `--mutate` line range ("start-end") into numbers. */
export function parseRange(range) {
  const m = /^(\d+)-(\d+)$/.exec(String(range));
  if (!m) throw new Error(`mutation-split: "${range}" is not a start-end line range`);
  return [Number(m[1]), Number(m[2])];
}

/**
 * Merge the two halves' Stryker reports into one, keeping from each only the mutants wholly inside that half's
 * CURRENT range. Each half restores its own incremental cache, and Stryker keeps a cached result for a mutant the
 * current `--mutate` range excludes: once a later push moves the split, the old half reports mutants that now
 * belong to the other one (review of #21633: 209 reported for 189 instrumented, 406 merged against 386). Filtering
 * by range drops those; the merged count must still equal Stryker's whole-file count, or the merge fails closed.
 * Mutant locations in a Stryker report are 1-based lines, the same as the ranges.
 */
export function mergeHalves(first, second, firstRange, secondRange, total) {
  const inside = ([lo, hi]) => (m) => m.location.start.line >= lo && m.location.end.line <= hi;
  const merged = { ...second, files: {} };
  const keys = new Set([...Object.keys(first.files ?? {}), ...Object.keys(second.files ?? {})]);
  for (const k of keys) {
    const mutants = [
      ...(first.files?.[k]?.mutants ?? []).filter(inside(firstRange)),
      ...(second.files?.[k]?.mutants ?? []).filter(inside(secondRange)),
    ];
    merged.files[k] = { ...(second.files?.[k] ?? first.files[k]), mutants };
  }
  const count = Object.values(merged.files).reduce((n, f) => n + f.mutants.length, 0);
  if (!(total > 0) || count !== total) {
    throw new Error(`mutation-split: merged ${count} mutants, but Stryker instruments ${total}: a half is missing or a mutant spans the split`);
  }
  return { report: merged, count };
}

async function main(argv) {
  if (argv[0] === "--merge") {
    const [, firstPath, secondPath, firstRange, secondRange, total, outPath] = argv;
    if (!outPath) throw new Error("usage: node scripts/mutation-split.mjs --merge <first.json> <second.json> <first-range> <second-range> <total> <out.json>");
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const { report, count } = mergeHalves(read(firstPath), read(secondPath), parseRange(firstRange), parseRange(secondRange), Number(total));
    writeFileSync(outPath, JSON.stringify(report));
    process.stdout.write(`merged both halves: ${count} of ${total} mutants\n`);
    return;
  }
  const fromConfig = argv[0] === "--config";
  const config = fromConfig ? JSON.parse(readFileSync(argv[1] ?? "", "utf8")) : undefined;
  const file = fromConfig ? mutatedFile(config) : argv[0];
  if (!file) throw new Error("usage: node scripts/mutation-split.mjs <file> | --config <stryker.conf.json>");
  const source = readFileSync(file, "utf8");
  const split = chooseSplit(await mutantSpans(file, source, config?.mutator?.excludedMutations ?? []), source.split("\n").length);
  process.stdout.write(
    `${fromConfig ? `file=${file}\n` : ""}line=${split.line}\nfirst=1-${split.line}\nsecond=${split.line + 1}-99999\ntotal=${split.total}\n`,
  );
  process.stderr.write(`mutation-split: ${file} splits after line ${split.line}: ${split.first} + ${split.second} = ${split.total} mutants\n`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
