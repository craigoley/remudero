#!/usr/bin/env node
// scripts/hand-build-body.mjs — write the pull request text of a hand build (W1-T19782).
//
// usage: node --import tsx scripts/hand-build-body.mjs <why-file> code|filing|withdraw <task file>...
//   code      the acceptance block holds each criterion of the task file: its claim, its proof and its guard mark.
//   filing    one criterion per task file: this plan-only pull request adds it.
//   withdraw  one criterion per task file: its retirement line, which main does not have yet.
// The why-file holds the prose. A code text also names its one task, because a guard mark counts only when a
// task record backs it.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "yaml";
import { isMainModule } from "./lib/argv.mjs";
import { renderAcceptanceBlock } from "../src/lib/plan-pr-emitter.js";

export const HAND_BUILD_BODY_MODES = Object.freeze(["code", "filing", "withdraw"]);
const FOOTER = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

function criteriaOf(mode, task, file) {
  if (mode === "code") return task.acceptance;
  if (mode === "filing") {
    return [{ claim: `This plan-only PR adds the ${task.id} filing.`, proof: `grep: ${task.id} in plan/tasks.d/${basename(file)}` }];
  }
  if (task.retirement !== "withdrawn") throw new Error(`${task.id}: retirement is not "withdrawn" in ${file}`);
  const [claim, line] = task.superseded_by
    ? [`The ${task.id} task file is withdrawn and superseded by ${task.superseded_by}.`, `superseded_by: ${task.superseded_by}`]
    : [`The ${task.id} task file is withdrawn.`, "retirement: withdrawn"];
  return [{ claim, proof: `grep: ${line} in plan/tasks.d/${basename(file)}` }];
}

/** The whole text: the prose, the acceptance block, a `## Decisions` part when the prose ends in one, and the task line. */
export function renderHandBuildBody(prose, mode, files) {
  if (!HAND_BUILD_BODY_MODES.includes(mode)) throw new Error(`unknown mode "${mode}": use ${HAND_BUILD_BODY_MODES.join(", ")}`);
  if (files.length === 0) throw new Error("name at least one task file");
  if (mode === "code" && files.length > 1) throw new Error("a code pull request carries one task; name one task file");
  const tasks = files.map(({ path, text }) => {
    const document = parse(text);
    const task = Array.isArray(document) ? document[0] : document;
    if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error(`${path}: expected one task record`);
    if (typeof task.id !== "string" || !/^W1-T[0-9]+[a-z]?$/.test(task.id)) throw new Error(`${path}: expected a valid task id`);
    if (typeof task.title !== "string" || !task.title.trim()) throw new Error(`${task.id}: expected a task title in ${path}`);
    if (mode === "code" && (!Array.isArray(task.acceptance) || task.acceptance.length === 0 || task.acceptance.some((criterion) => !criterion || typeof criterion.claim !== "string" || !criterion.claim.trim() || typeof criterion.proof !== "string" || !criterion.proof.trim()))) {
      throw new Error(`${task.id}: expected non-empty acceptance criteria with claims and proofs in ${path}`);
    }
    return { path, task };
  });
  const [head, ...decisions] = prose.trimEnd().split(/\n(?=## Decisions)/);
  const block = renderAcceptanceBlock(tasks.flatMap(({ path, task }) => criteriaOf(mode, task, path)));
  const parts = [head.replace(/\n*## Acceptance\s*$/, "").trimEnd(), block, ...decisions];
  if (!prose.includes(FOOTER)) parts.push(FOOTER);
  if (mode === "code" && !/^Remudero-Task:/m.test(prose)) parts.push(`Remudero-Task: ${tasks[0].task.id}`);
  return `${parts.join("\n\n")}\n`;
}

if (isMainModule(import.meta.url)) {
  const [why, mode, ...paths] = process.argv.slice(2);
  try {
    if (!why || !mode) throw new Error("usage: hand-build-body.mjs <why-file> code|filing|withdraw <task file>...");
    process.stdout.write(renderHandBuildBody(readFileSync(why, "utf8"), mode, paths.map((path) => ({ path, text: readFileSync(path, "utf8") }))));
  } catch (error) {
    console.error(`hand-build-body: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
