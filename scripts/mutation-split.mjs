#!/usr/bin/env node
// W1-T15950: how mutation-ratchet's two parallel halves divide the mutate set.
//
// Stryker keeps a mutant only when a `--mutate file:start-end` range wholly contains it, so a split line
// that a mutant spans drops that mutant from both halves. A fixed line rots the moment the file above it
// changes (review of #21633: one added line moved a function across line 327 and lost a mutant). This
// script resolves every file stryker.conf.json mutates, places every mutant with Stryker's own
// instrumenter (the same one `npx stryker run` uses), and picks the one cut, in one file, that no mutant
// spans and that balances the halves best. Files before the cut go wholly to the first half, files after
// it wholly to the second, so every configured file is mutated by exactly one half (review of #21633: a
// multi-file mutate set must be partitioned, never refused). Both halves run it on the same tree, so they
// agree; mutation-ratchet's merge step still checks the merged count against Stryker's count and fails closed.
//
// CLI: node scripts/mutation-split.mjs <file>...  ->  GitHub output lines `first=`, `second=` (--mutate specs), `total=`.
//      node scripts/mutation-split.mjs --config stryker.conf.json  ->  the same, for every file the config mutates.
//      node scripts/mutation-split.mjs --merge <first.json> <second.json> <first-spec> <second-spec> <total> <out.json>
import { promises as fsPromises, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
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
 * Every file a Stryker config mutates, as Stryker itself selects them: this asks Stryker's own ProjectReader (the
 * code `npx stryker run` uses), from the current directory, so pattern order, `!` exclusions, a later entry adding a
 * file back, and ignorePatterns all resolve exactly as in the real run (review of #21633: resolving exclusions last
 * dropped a file that a later entry re-added). An entry with a range of its own (`file:1-20`) already names part of
 * a file, and a set that selects nothing would mutate nothing; both are refused, so the job fails closed.
 */
export async function mutatedFiles(config) {
  const mutate = config?.mutate;
  if (!Array.isArray(mutate) || mutate.length === 0 || mutate.some((e) => typeof e !== "string" || e.length === 0)) {
    throw new Error(`mutation-split: stryker.conf.json's mutate must be a non-empty list of paths or globs, got ${JSON.stringify(mutate)}`);
  }
  const ranged = mutate.find((e) => !e.startsWith("!") && /:\d+(?::\d+)?-\d+(?::\d+)?$/.test(e));
  if (ranged) throw new Error(`mutation-split: mutate entry ${JSON.stringify(ranged)} carries a range of its own, which a split cannot keep whole`);
  // Stryker's package exports only its CLI, so its ProjectReader is loaded from the installed package by path. If a
  // Stryker upgrade moves it, this import fails and the job fails closed rather than guessing at Stryker's rules.
  // Its modules import each other in a cycle, so the package entry loads first to initialize them in Stryker's order.
  await import("@stryker-mutator/core");
  const core = dirname(createRequire(import.meta.url).resolve("@stryker-mutator/core/package.json"));
  const { ProjectReader } = await import(pathToFileURL(join(core, "dist", "src", "fs", "project-reader.js")).href);
  const reader = new ProjectReader({ readdir: (...args) => fsPromises.readdir(...args) }, SILENT, {
    mutate,
    tempDirName: config.tempDirName ?? ".stryker-tmp",
    ignorePatterns: config.ignorePatterns ?? [],
    incremental: false,
    incrementalFile: config.incrementalFile ?? "reports/stryker-incremental.json",
    force: false,
    htmlReporter: { fileName: config.htmlReporter?.fileName ?? "reports/mutation/mutation.html" },
    jsonReporter: { fileName: config.jsonReporter?.fileName ?? "reports/mutation/mutation.json" },
    testFiles: [],
  });
  const descriptions = reader.resolveFileDescriptions(await reader.resolveInputFileNames());
  const files = Object.entries(descriptions)
    .filter(([, d]) => d.mutate === true)
    .map(([abs]) => relative(process.cwd(), abs).split(sep).join("/"))
    .sort();
  if (files.length === 0) throw new Error(`mutation-split: stryker.conf.json's mutate ${JSON.stringify(mutate)} selects no file to mutate`);
  const comma = files.find((f) => f.includes(","));
  if (comma) throw new Error(`mutation-split: mutated file ${JSON.stringify(comma)} has a comma in its path, which a --mutate spec cannot carry`);
  return files;
}

/**
 * Divide `targets` (each a file with its mutant spans and line count, in a fixed order) into two `--mutate` specs.
 * The cut is after line L of one file (0 = before it, lineCount = after it), at a line no span crosses, with both
 * halves non-empty and as even as possible. Earlier files go wholly to the first half, later ones to the second.
 */
export function planSplit(targets) {
  const total = targets.reduce((n, t) => n + t.spans.length, 0);
  if (total < 2) throw new Error(`mutation-split: ${total} mutant(s) — nothing to split`);
  let best = null;
  let before = 0;
  targets.forEach((t, k) => {
    for (let line = 0; line <= t.lineCount; line++) {
      if (t.spans.some(([start, end]) => start <= line && end > line)) continue;
      const first = before + t.spans.filter(([, end]) => end <= line).length;
      if (first === 0 || first === total) continue;
      const imbalance = Math.abs(total - 2 * first);
      // On a tie, a cut at a file's end keeps that file whole in one half.
      const boundary = line === 0 || line === t.lineCount;
      if (best === null || imbalance < best.imbalance || (imbalance === best.imbalance && boundary && !best.boundary)) {
        best = { k, line, first, imbalance, boundary };
      }
    }
    before += t.spans.length;
  });
  if (best === null) throw new Error("mutation-split: no line separates the mutants into two non-empty halves");
  const cut = targets[best.k];
  const firstParts = targets.slice(0, best.k).map((t) => t.file);
  const secondParts = targets.slice(best.k + 1).map((t) => t.file);
  if (best.line >= cut.lineCount) firstParts.push(cut.file);
  else if (best.line > 0) firstParts.push(`${cut.file}:1-${best.line}`);
  if (best.line === 0) secondParts.unshift(cut.file);
  else if (best.line < cut.lineCount) secondParts.unshift(`${cut.file}:${best.line + 1}-99999`);
  return { first: firstParts.join(","), second: secondParts.join(","), firstCount: best.first, secondCount: total - best.first, total, file: cut.file, line: best.line };
}

/** Parse a `--mutate` spec ("a.ts:1-20,b.ts") into each file's 1-based line range; a bare path is the whole file. */
export function parseSpec(spec) {
  const ranges = {};
  for (const part of String(spec).split(",")) {
    const m = /^([^:]+?)(?::(\d+)-(\d+))?$/.exec(part);
    if (!m) throw new Error(`mutation-split: "${part}" is not a path or a path:start-end range`);
    if (m[1] in ranges) throw new Error(`mutation-split: "${m[1]}" appears twice in one half`);
    ranges[m[1]] = m[2] === undefined ? [1, Infinity] : [Number(m[2]), Number(m[3])];
  }
  return ranges;
}

/**
 * Merge the two halves' Stryker reports into one, keeping from each only the mutants wholly inside that half's
 * CURRENT spec. Each half restores its own incremental cache, and Stryker keeps a cached result for a mutant the
 * current `--mutate` set excludes: once a later push moves the cut, the old half reports mutants that now belong to
 * the other one (review of #21633: 209 reported for 189 instrumented, 406 merged against 386). Filtering by spec
 * drops those; the merged count must still equal Stryker's count over the whole mutate set, or the merge fails
 * closed. Report keys are the mutated paths, and mutant locations are 1-based lines, the same as the specs.
 */
export function mergeHalves(first, second, firstSpec, secondSpec, total) {
  const inside = (spec, file) => (m) => {
    const range = spec[file];
    return range !== undefined && m.location.start.line >= range[0] && m.location.end.line <= range[1];
  };
  const merged = { ...second, files: {} };
  const keys = new Set([...Object.keys(first.files ?? {}), ...Object.keys(second.files ?? {})]);
  for (const k of keys) {
    const mutants = [
      ...(first.files?.[k]?.mutants ?? []).filter(inside(firstSpec, k)),
      ...(second.files?.[k]?.mutants ?? []).filter(inside(secondSpec, k)),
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
    const [, firstPath, secondPath, firstSpec, secondSpec, total, outPath] = argv;
    if (!outPath) throw new Error("usage: node scripts/mutation-split.mjs --merge <first.json> <second.json> <first-spec> <second-spec> <total> <out.json>");
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    const { report, count } = mergeHalves(read(firstPath), read(secondPath), parseSpec(firstSpec), parseSpec(secondSpec), Number(total));
    writeFileSync(outPath, JSON.stringify(report));
    process.stdout.write(`merged both halves: ${count} of ${total} mutants\n`);
    return;
  }
  const fromConfig = argv[0] === "--config";
  const config = fromConfig ? JSON.parse(readFileSync(argv[1] ?? "", "utf8")) : undefined;
  const files = fromConfig ? await mutatedFiles(config) : argv;
  if (files.length === 0) throw new Error("usage: node scripts/mutation-split.mjs <file>... | --config <stryker.conf.json>");
  const targets = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    targets.push({ file, spans: await mutantSpans(file, source, config?.mutator?.excludedMutations ?? []), lineCount: source.split("\n").length });
  }
  const split = planSplit(targets);
  process.stdout.write(`first=${split.first}\nsecond=${split.second}\ntotal=${split.total}\n`);
  process.stderr.write(
    `mutation-split: ${files.length} file(s) split after ${split.file} line ${split.line}: ${split.firstCount} + ${split.secondCount} = ${split.total} mutants\n`,
  );
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
