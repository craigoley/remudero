#!/usr/bin/env node
// scripts/date-ahead.mjs — DOES THIS PULL REQUEST ADD A DATE THAT HAS YET TO COME, AND WHICH ONE COMES FIRST?
//
// Main turned red at 2026-12-29T00:00Z with no merge: #25210 had given a trial a start 79 minutes after its merge, and two
// tests held only until then. No run before a merge could see it, and the weekly sweep (scripts/clock-sweep.mjs) comes too
// late for a date hours away. So ci-shard asks this script, and runs the fast tests a second time with the clock just past
// the date (scripts/clock-shift.mjs). It costs that only when src/ gains such a date: 4 of 2,319 merges in two months.
//
// WHAT IT SEES: an ISO date written out in code that this pull request adds under src/. WHAT IT DOESN'T: a date the code
// computes (a start plus 28 days, an old date plus 90), a date outside src/ and test/, and every date in src/ after the
// first. That second run is past the first date only; each later one is named in the log. The weekly sweep remains for those.
//
// A DATE IN A TEST FILE (`--tests`) is that file's own affair: #25288's test held only until 2027-01-01T00:00Z and turned main
// red that night. Each such file runs alone, just past its LAST date: what holds only until an earlier one fails there too.
//
// Prints the date, or `<file>=<date>` for each test file, or nothing. An error prints nothing on stdout and exits 1, and the caller runs without the second look.

import { spawnSync } from "node:child_process";
import { maskComments } from "./clock-signature-ratchet.mjs";
import { isMainModule, parseArgv } from "./lib/argv.mjs";

const DAY_MS = 86_400_000;
/** A date further off than the weekly sweep's own shift (400 days) is that sweep's to find, and no concern of this merge. */
export const LOOK_AHEAD_DAYS = 400;
/** How far past the date the second run's clock starts. Local dates and "after, not at" comparisons are settled by then. */
export const PAST_MS = 60 * 60_000;
/** Only these names reach the shell that runs them. */
const TEST_FILE = /^test\/[\w./-]+\.test\.ts$/;
const ISO_DATE = /\b20\d\d-[01]\d-[0-3]\d(?:T[0-2]\d:[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-][0-2]\d:?[0-5]\d)?)?/g;

/** The instant a written date names. One without a zone is read as UTC, the zone of every runner and of the host. */
function instantOf(text) {
  return Date.parse(/T.*(?:Z|[+-]\d\d:?\d\d)$/.test(text) || !text.includes("T") ? text : `${text}Z`);
}

/** The lines a `git diff -U0` adds, by file, and the text of the lines it takes away. */
export function changedLines(diff) {
  const added = new Map();
  const removed = [];
  let file;
  let line = 0;
  let inHunk = false;
  for (const row of diff.split("\n")) {
    if (row.startsWith("diff --git ")) inHunk = false;
    else if (!inHunk && row.startsWith("+++ ")) file = row.startsWith("+++ b/") ? row.slice(6) : undefined;
    else if (row.startsWith("@@ ")) {
      inHunk = true;
      line = Number(/\+(\d+)/.exec(row)[1]);
    } else if (inHunk && row.startsWith("-")) removed.push(row.slice(1));
    else if (inHunk && row.startsWith("+") && file !== undefined) {
      if (!added.has(file)) added.set(file, new Set());
      added.get(file).add(line);
      line += 1;
    }
  }
  return { added, removed: removed.join("\n") };
}

/** Every date the change adds to code that has yet to come, soonest first: `[{ at, text, file, line }]`.
 *  A date that two files name counts once, or with `perFile` once in each. */
export function datesAhead(diff, readHead, now, { perFile = false } = {}) {
  const { added, removed } = changedLines(diff);
  const moved = new Set(removed.match(ISO_DATE) ?? []);
  const found = new Map();
  for (const [file, lines] of added) {
    if (!file.endsWith(".ts")) continue;
    const code = maskComments(readHead(file)).split("\n");
    for (const line of lines) {
      for (const text of (code[line - 1] ?? "").match(ISO_DATE) ?? []) {
        const at = instantOf(text);
        const key = `${at} ${perFile ? file : ""}`;
        if (moved.has(text) || !(at > now) || at > now + LOOK_AHEAD_DAYS * DAY_MS || found.has(key)) continue;
        found.set(key, { at, text, file, line });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.at - b.at);
}

/** The FK_SHIFT_DAYS that puts a run's clock just past `at`. */
export function shiftDaysPast(at, now) {
  return ((at + PAST_MS - now) / DAY_MS).toFixed(5);
}

export function main(argv, { run = spawnSync, now = Date.now(), print = console.log, log = console.error } = {}) {
  const { values } = parseArgv(argv, { base: { type: "string" }, "shift-past": { type: "string" }, tests: { type: "boolean" } }, { allowPositionals: false });
  if (values["shift-past"] !== undefined) {
    const at = Date.parse(values["shift-past"]);
    if (Number.isNaN(at)) {
      log(`date-ahead: ${values["shift-past"]} is no date`);
      return 1;
    }
    print(shiftDaysPast(at, now));
    return 0;
  }
  const git = (...args) => {
    const r = run("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr ?? "").trim().slice(0, 200)}`);
    return r.stdout;
  };
  let dates;
  try {
    const diff = git("-c", "core.quotePath=false", "diff", "-U0", "--no-color", "--no-ext-diff", `${values.base}...HEAD`, "--", values.tests ? "test" : "src");
    dates = datesAhead(diff, (file) => git("show", `HEAD:${file}`), now, { perFile: values.tests });
  } catch (error) {
    log(`date-ahead: the change could not be read, so no second run looks past a date (${error.message})`);
    return 1;
  }
  const say = ({ text, file, line }) => `${text} (${file}:${line})`;
  if (values.tests) {
    const last = new Map(dates.filter(({ file }) => TEST_FILE.test(file)).map((date) => [date.file, date]));
    for (const date of last.values()) log(`date-ahead: a test runs once more, just past the last date added to it: ${say(date)}`);
    if (last.size > 0) print([...last.values()].map(({ at, file }) => `${file}=${new Date(at).toISOString()}`).join(" "));
    else log("date-ahead: this change adds no date to a test that has yet to come");
    return 0;
  }
  if (dates.length === 0) {
    log("date-ahead: this change adds no date to src/ that has yet to come");
    return 0;
  }
  log(`date-ahead: the fast tests run a second time, just past ${say(dates[0])}`);
  for (const later of dates.slice(1)) log(`date-ahead: NOT looked past: ${say(later)}`);
  print(new Date(dates[0].at).toISOString());
  return 0;
}

if (isMainModule(import.meta.url)) process.exit(main(process.argv.slice(2)));
