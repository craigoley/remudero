#!/usr/bin/env node
// scripts/select-executed-suites.mjs — W1-T18629: the suites a short coverage shard runs beside its own.
//
// The short selection takes the suites that NAME a changed symbol or one of its direct callers. A suite that reaches
// the change several calls deep names neither, and PR #23679 merged green while such a suite was broken. Main's
// nightly impact map knows which suites EXECUTED each function, so this prints the ones that ran the changed code
// and are not already selected (src/lib/test-impact-map.ts executedSuites holds the rule and its limit).
//
// Each suite belongs to one shard by a hash of its own path. The answer for one suite then depends on no other
// suite, so two shards that read different maps never move a suite between them. It only ever adds: with no map, or
// a git read that fails, it prints nothing, says why on stderr and exits 0.
//
// Usage: node --import tsx scripts/select-executed-suites.mjs --changed-files <path> --selected <path>
//          --impact-map <path> --shard <index>/<count>
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgv, isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";
import { parseShard } from "./test-tier-manifest.mjs";
import { readExecutedSuites } from "../src/lib/test-impact-map.ts";

/** The one shard, 1 to `count`, that runs `suite`. */
export function shardOfSuite(suite, count) {
  return (createHash("sha256").update(suite).digest().readUInt32BE(0) % count) + 1;
}

const lines = (path) => readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter(Boolean);

export function main(argv, { root = REPO_ROOT, out = console.log, err = console.error } = {}) {
  const { values } = parseArgv(argv, {
    "changed-files": { type: "string" },
    selected: { type: "string" },
    "impact-map": { type: "string" },
    shard: { type: "string" },
  });
  const shard = parseShard(values.shard);
  if (!values["changed-files"] || !values.selected || !values["impact-map"] || !shard) {
    err("usage: select-executed-suites.mjs --changed-files <path> --selected <path> --impact-map <path> --shard <index>/<count>");
    return 2;
  }
  const selected = new Set(lines(values.selected));
  const { suites, problem } = readExecutedSuites(root, values["impact-map"], lines(values["changed-files"]));
  // A suite deleted or moved since the map was taken cannot run.
  const added = suites.filter((s) => !selected.has(s) && existsSync(join(root, s)));
  const mine = added.filter((s) => shardOfSuite(s, shard.count) === shard.index);
  err(`EXECUTED-SUITES: ${JSON.stringify({ added: added.length, shard: mine, ...(problem === undefined ? {} : { problem }) })}`);
  if (mine.length > 0) out(mine.join("\n"));
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
