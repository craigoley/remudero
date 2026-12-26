#!/usr/bin/env node
// scripts/select-executed-suites.mjs — W1-T18629: the suites a short coverage shard runs beside its own.
//
// The short selection takes the suites that NAME a changed symbol or one of its direct callers. A suite that reaches
// the change several calls deep names neither, and PR #23679 merged green while such a suite was broken. Main's
// nightly impact map knows which suites EXECUTED each function, so this prints the ones that ran the changed code
// and are not already selected (src/lib/test-impact-map.ts executedSuites holds the rule and its limit).
//
// W1-T19135: a changed top-level constant adds the suites that ran a function using it, under the same limit. A constant
// whose users more suites ran is named with that count in the EXECUTED-SUITES line, and adds none for them.
//
// It prints the whole list. test-tier-manifest.mjs `--also` places it, by duration, around the short selection
// (W1-T18703); every shard of a run reads one night's map, so every shard places the same list. It only ever adds:
// with no map, or a git read that fails, it prints nothing, says why on stderr and exits 0.
//
// Usage: node --import tsx scripts/select-executed-suites.mjs --changed-files <path> --selected <path>
//          --impact-map <path>
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgv, isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";
import { readExecutedSuites } from "../src/lib/test-impact-map.ts";

const lines = (path) => readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);

export function main(argv, { root = REPO_ROOT, out = console.log, err = console.error } = {}) {
  const { values } = parseArgv(argv, {
    "changed-files": { type: "string" },
    selected: { type: "string" },
    "impact-map": { type: "string" },
  });
  if (!values["changed-files"] || !values.selected || !values["impact-map"]) {
    err("usage: select-executed-suites.mjs --changed-files <path> --selected <path> --impact-map <path>");
    return 2;
  }
  const selected = new Set(lines(values.selected));
  const { suites, overLimit, problem } = readExecutedSuites(root, values["impact-map"], lines(values["changed-files"]));
  // A suite deleted or moved since the map was taken cannot run.
  const added = suites.filter((s) => !selected.has(s) && existsSync(join(root, s)));
  err(`EXECUTED-SUITES: ${JSON.stringify({ added: added.length, ...(overLimit === undefined ? {} : { overLimit }), ...(problem === undefined ? {} : { problem }) })}`);
  if (added.length > 0) out(added.join("\n"));
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
