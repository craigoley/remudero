#!/usr/bin/env node
// scripts/clock-sweep-deliver.mjs (W1-T5033) -- one needs-human issue per NEW drifting suite.
//
// The aggregate delivery keys ONE thread per source, so a suite that starts drifting is a comment
// on an old issue: nobody is paged about a new suite because nothing new opens. This reads the
// sweep's report, finds the NEW DRIFT section and delivers each suite as its own issue, keyed
// `clock-sweep:<suite>` (a folder's `/` written as `:`) and looked up WITHOUT the label filter, so a thread a human relabelled is
// commented on and never duplicated weekly.
//
// Usage: node scripts/clock-sweep-deliver.mjs --report sweep-report.txt   (env: RUN_URL, RUN_WHEN)
// Exit 1 if a report read, delivery, or recovery fails.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isMainModule } from "./lib/argv.mjs";
import { deriveCandidates, runnableCandidates } from "./clock-sweep.mjs";
import {
  buildBody, deliver, isWorkflowAlertDelivery, markerFor, MAX_WORKFLOW_ALERT_BODY, resolveIssueFamily, stageWorkflowAlert,
} from "./needs-human-issue.mjs";

const SOURCE = "clock-sweep";
const SUITE_LINE_RE = /^ {2}test\/([A-Za-z0-9._/-]+)\.test\.ts\s*$/;

/** Pure. The NEW DRIFT suites of a sweep report: `{suite, fuse, detail}`, fuse and detail null/empty when the block is absent. */
export function parseNewDrift(reportText) {
  const lines = String(reportText ?? "").split("\n");
  const header = lines.findIndex((l) => /^NEW DRIFT\b[^\d\n]*\d+ suite\(s\)/.test(l));
  if (header === -1) return [];
  const names = [];
  for (let i = header + 1; i < lines.length; i++) {
    const m = SUITE_LINE_RE.exec(lines[i]);
    if (!m) break;
    names.push(m[1]);
  }
  return names.map((suite) => {
    const at = lines.findIndex((l, i) => SUITE_LINE_RE.exec(l)?.[1] === suite && /^ {4}fails by/.test(lines[i + 1] ?? ""));
    if (at === -1) return { suite, fuse: null, detail: "" };
    const block = [];
    for (let i = at; i < lines.length && (i === at || lines[i].startsWith("    ")); i++) block.push(lines[i]);
    const fuse = /\+(\d+) days/.exec(block[1]);
    return { suite, fuse: fuse ? Number(fuse[1]) : null, detail: block.join("\n") };
  });
}

// An alert's source may hold `:` but no `/`, and one refused source refuses its whole artifact. No suite id holds a
// `:` (SUITE_LINE_RE), so two suites never share a key.
const issueKey = (suite) => suite.replaceAll("/", ":");

/** Pure. The delivery for one suite, built with needs-human-issue's own envelope. */
export function issueFor(entry, { runUrl, when, maxBody } = {}) {
  const source = `${SOURCE}:${issueKey(entry.suite)}`;
  const title =
    entry.fuse === 0
      ? `clock-sweep: ${entry.suite} fails with NO clock shift (a runner or environment defect, NOT clock drift)`
      : `clock-sweep: ${entry.suite} drifts on the wall clock${entry.fuse === null ? "" : ` (fails by +${entry.fuse} days)`}`;
  const preamble = [
    `Repair it one of two ways: derive the fixture at run time, or record the suite in driftingSuitesAtCapture in scripts/clock-sweep-baseline.json with a reason.`,
    `This issue can be CLOSED BY THE FIXING PR or automatically by a later sweep that confirms recovery.`,
  ].join("\n");
  return { source, title, body: buildBody({ source, marker: markerFor(source), runUrl, log: entry.detail, when, preamble, maxBody }) };
}

/** Delivers every NEW drifting suite, continuing past a failed one so it cannot hide the rest. Returns the exit code. */
export function deliverNewDrift({ reportText, deliverFn = deliver, env = process.env, repo, log = console.log, error = console.error }) {
  let code = 0;
  const workflow = isWorkflowAlertDelivery(env);
  for (const entry of parseNewDrift(reportText)) {
    const issue = issueFor(entry, { runUrl: env.RUN_URL, when: env.RUN_WHEN, maxBody: workflow ? MAX_WORKFLOW_ALERT_BODY : undefined });
    try {
      const result = workflow ? stageWorkflowAlert({ ...issue, action: "raise" }, env) : deliverFn({ ...issue, anyLabel: true, repo });
      const delivery = result.action === "staged" ? "queued alert"
        : result.action === "comment" ? `commented on #${result.number}` : `opened ${result.url}`;
      log(`clock-sweep-deliver: ${entry.suite} -> ${delivery}`);
    } catch (err) {
      error(`clock-sweep-deliver: DELIVERY FAILED for ${entry.suite} -- ${err.message}`);
      code = 1;
    }
  }
  return code;
}

function recoveredSuites(reportText) {
  const lines = reportText.split(/\r?\n/);
  if (!lines.some((line) => /^clock-sweep — shift \+/.test(line)) ||
      lines.some((line) => line.startsWith("SHARDS DISAGREE"))) return new Set();

  const unreached = new Set();
  for (const line of lines) {
    if (!/^(?:UNREACHED|MISSING SHARD) /.test(line)) continue;
    const match = /^(?:UNREACHED — |MISSING SHARD .*; its )(\d+) suite\(s\).*?: (.*)$/.exec(line);
    if (!match || / \+ \d+ more$/.test(match[2])) return new Set();
    const suites = match[2] ? match[2].split(", ") : [];
    if (suites.length !== Number(match[1])) return new Set();
    for (const suite of suites) unreached.add(suite);
  }

  const driftCount = /^WALL-CLOCK DRIFT — (\d+) suite\(s\)/m.exec(reportText);
  const drift = new Set(Array.from(reportText.matchAll(/^ {2}test\/(.+)\.test\.ts\r?\n {4}fails by/gm), (match) => match[1]));
  if (drift.size !== Number(driftCount?.[1] ?? 0)) return new Set();

  // A standalone report records each passing suite. The aggregate report summarizes the same
  // checkout's population, with any missing shards and budget omissions listed separately.
  const reached = Array.from(reportText.matchAll(/^ {2}\[ *\d+\/\d+\] ok +([A-Za-z0-9._/-]+)\r?$/gm), (match) => match[1]);
  if (/^ {2}shards +: \d+\/\d+ present\r?$/m.test(reportText)) {
    if (!/^(?:AT CEILING|BELOW CEILING|OVER CEILING|STALE EXCLUSIONS|BROWSER SUITES IN THE POPULATION|PASS|UNREACHED|MISSING SHARD) /m.test(reportText)) {
      return new Set();
    }
    const population = runnableCandidates(deriveCandidates());
    const expected = /^ {2}will run +: (\d+)\r?$/m.exec(reportText);
    if (population.length !== Number(expected?.[1])) return new Set();
    reached.push(...population);
  }
  return new Set(reached.filter((suite) => /^[A-Za-z0-9._/-]+$/.test(suite) && !unreached.has(suite) && !drift.has(suite)));
}

export function main({
  argv = process.argv.slice(2),
  env = process.env,
  readFile = (p) => readFileSync(p, "utf8"),
  deliverFn = deliver,
  log = console.log,
  error = console.error,
} = {}) {
  const { values } = parseArgs({ args: argv, options: { report: { type: "string" }, repo: { type: "string" } } });
  if (!values.report) {
    error("clock-sweep-deliver: --report is required");
    return 1;
  }
  let reportText;
  try {
    reportText = readFile(values.report);
  } catch (err) {
    error(`clock-sweep-deliver: cannot read the report ${values.report} -- ${err.message}`);
    return 1;
  }
  const code = deliverNewDrift({ reportText, deliverFn, env, repo: values.repo, log, error });
  try {
    const recovered = recoveredSuites(reportText);
    if (recovered.size === 0) return code;
    const body = `The sweep reached this suite and found it free of wall-clock drift.\n\nRecovering sweep: ${env.RUN_URL || values.report}`;
    if (isWorkflowAlertDelivery(env)) {
      const artifactEnv = { ...env, GITHUB_STEP_SUMMARY: undefined };
      for (const suite of recovered) {
        const source = `${SOURCE}:${issueKey(suite)}`;
        stageWorkflowAlert({ source, action: "resolve", title: `${source} recovered`, body: `${markerFor(source)}\n${body}` }, artifactEnv);
      }
      log(`clock-sweep-deliver: queued recovery for ${recovered.size} reached suite(s)`);
      return code;
    }
    const keys = new Set([...recovered].map(issueKey));
    const numbers = resolveIssueFamily({
      source: SOURCE,
      repo: values.repo,
      shouldClose: (key) => keys.has(key),
      body,
    });
    for (const number of numbers) log(`clock-sweep-deliver: closed recovered issue #${number}`);
    return code;
  } catch (err) {
    error(`clock-sweep-deliver: RESOLVE FAILED -- ${err.message}`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
