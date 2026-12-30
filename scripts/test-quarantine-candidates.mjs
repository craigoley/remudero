#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { isMainModule, parseArgv } from "./lib/argv.mjs";
import { listTestFiles, readDurationEvidence } from "./test-tier-manifest.mjs";

const HELP = "Usage: node scripts/test-quarantine-candidates.mjs --duration <test-durations.json> " +
  "--results <read-map-results.ndjson> --mutation <stryker-report.json>\n" +
  "Repeat each flag for local evidence files. Supply one results file per observed run. " +
  "Mutation evidence requires killedBy IDs linked to testFiles. Prints JSON to stdout.";

export function rankQuarantineCandidates(costs, failures, runCount, killsBySuite) {
  if (!Number.isSafeInteger(runCount) || runCount < 1) return [];
  const measured = Object.entries(costs).filter(([, cost]) => Number.isFinite(cost) && cost >= 0);
  measured.sort(([a, left], [b, right]) => right - left || a.localeCompare(b));
  if (measured.length === 0) return [];
  const middle = measured.length / 2;
  const median = measured[Math.ceil(middle) - 1][1] / 2 + measured[Math.floor(middle)][1] / 2;
  const suites = [...killsBySuite.keys()].sort();
  const rows = [];
  for (const [suite, costMs] of measured) {
    if (costMs <= median || !Object.hasOwn(failures, suite) || failures[suite] !== 0) continue;
    const kills = killsBySuite.get(suite);
    if (!kills?.size) continue;
    const coveringSuite = suites.find(other => other !== suite &&
      [...kills].every(mutant => killsBySuite.get(other).has(mutant)));
    if (coveringSuite) rows.push({ suite, costMs, runCount, coveringSuite });
  }
  return rows;
}

function readOutcomes(paths) {
  const failures = Object.create(null);
  const observations = new Map();
  for (const path of paths) {
    const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
    const summary = rows.pop();
    if (summary?.finished !== true || typeof summary.success !== "boolean" || rows.length === 0 ||
        rows.some(row => typeof row?.suite !== "string" || typeof row.passed !== "boolean") ||
        summary.success !== rows.every(row => row.passed)) {
      throw new Error(`${path}: expected complete suite results with attributable outcomes`);
    }
    const bySuite = new Map();
    for (const { suite, passed } of rows) bySuite.set(suite, passed && bySuite.get(suite) !== false);
    for (const [suite, passed] of bySuite) {
      failures[suite] = (failures[suite] ?? 0) + Number(!passed);
      observations.set(suite, (observations.get(suite) ?? 0) + 1);
    }
  }
  for (const [suite, count] of observations) {
    if (count !== paths.length) delete failures[suite];
  }
  return failures;
}

function readMutationKills(paths, knownSuites) {
  const kills = new Map();
  let unattributedKills = 0;
  for (const [reportIndex, path] of paths.entries()) {
    const report = JSON.parse(readFileSync(path, "utf8"));
    if (typeof report?.schemaVersion !== "string" || !report.files ||
        typeof report.files !== "object" || Array.isArray(report.files)) {
      throw new Error(`${path}: expected a Stryker JSON report`);
    }
    const suiteByTest = new Map();
    for (const [suite, file] of Object.entries(report.testFiles ?? {})) {
      for (const { id } of file.tests) {
        if (typeof id !== "string") throw new Error(`${path}: invalid test ID for ${suite}`);
        if (suiteByTest.has(id)) throw new Error(`${path}: duplicate test ID ${id}`);
        suiteByTest.set(id, suite);
      }
    }
    for (const [source, { mutants }] of Object.entries(report.files)) {
      const seen = new Set();
      for (const mutant of mutants) {
        if (typeof mutant.id !== "string" || seen.has(mutant.id)) {
          throw new Error(`${path}: missing or duplicate mutant ID for ${source}`);
        }
        seen.add(mutant.id);
        if (mutant.status !== "Killed") continue;
        const ids = mutant.killedBy ?? [];
        if (!Array.isArray(ids)) throw new Error(`${path}: invalid killedBy for ${source}`);
        if (ids.length === 0 || ids.some(id => !suiteByTest.has(id))) unattributedKills++;
        for (const id of ids) {
          const suite = suiteByTest.get(id);
          if (!knownSuites.has(suite)) continue;
          if (!kills.has(suite)) kills.set(suite, new Set());
          kills.get(suite).add(JSON.stringify([reportIndex, source, mutant.id]));
        }
      }
    }
  }
  return { kills, unattributedKills };
}

function main(argv) {
  const fileList = { type: "string", multiple: true };
  const { values, helpRequested } = parseArgv(argv, {
    duration: fileList, results: fileList, mutation: fileList,
  }, { allowPositionals: false, helpText: HELP });
  if (helpRequested) return;
  const inputs = ["duration", "results", "mutation"].map(name => {
    if (!values[name]?.length) throw new Error(`--${name} is required\n${HELP}`);
    return [...new Set(values[name].map(path => realpathSync(path)))];
  });
  const [durationPaths, resultPaths, mutationPaths] = inputs;
  const suites = listTestFiles(process.cwd());
  const { measured, warnings } = readDurationEvidence(durationPaths, suites);
  const failures = readOutcomes(resultPaths);
  const { kills, unattributedKills } = readMutationKills(mutationPaths, new Set(suites));
  console.log(JSON.stringify({
    runCount: resultPaths.length,
    unattributedKills,
    warnings,
    candidates: unattributedKills === 0 ? rankQuarantineCandidates(measured, failures, resultPaths.length, kills) : [],
  }, null, 2));
}

if (isMainModule(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`test-quarantine-candidates: ${error.message}`);
    process.exitCode = 1;
  }
}
