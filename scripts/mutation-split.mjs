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
import { readFileSync } from "node:fs";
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
export async function mutantSpans(fileName, source) {
  const injector = createInjector()
    .provideValue(commonTokens.logger, SILENT)
    .provideValue(commonTokens.getLogger, () => SILENT)
    .provideValue(commonTokens.options, { disableTypeChecks: false, mutator: { plugins: null, excludedMutations: [] } });
  const { mutants } = await createInstrumenter(injector).instrument(
    [{ name: fileName, content: source, mutate: true }],
    { plugins: null, excludedMutations: [], ignorers: [] },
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

async function main([file]) {
  if (!file) throw new Error("usage: node scripts/mutation-split.mjs <file>");
  const source = readFileSync(file, "utf8");
  const split = chooseSplit(await mutantSpans(file, source), source.split("\n").length);
  process.stdout.write(
    `line=${split.line}\nfirst=1-${split.line}\nsecond=${split.line + 1}-99999\ntotal=${split.total}\n`,
  );
  process.stderr.write(`mutation-split: ${file} splits after line ${split.line}: ${split.first} + ${split.second} = ${split.total} mutants\n`);
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
