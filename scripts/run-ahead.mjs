#!/usr/bin/env node
// Runs a list of commands a few at a time and keeps each result in a file (src/lib/preflight-ahead.ts reads them).
// `rmd preflight` waits inside one synchronous spawn after another, so only another process can run these beside them.
//
//   node scripts/run-ahead.mjs <dir>     <dir>/plan.json: { width, commands: [{ file, args, cwd, set, drop }] }
//
// Command <i> leaves <i>.out, <i>.err and, once it has ended, <i>.json: { status, signal, error, ms }. Its caller holds
// this process's stdin open: when the caller ends, however it ends, every command still running ends too.
import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const { width, commands } = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"));
const running = new Set();
let next = 0;

function endAll() {
  for (const child of running) {
    try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") console.error(`run-ahead: ${error.message}`); }
  }
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
}

function keep(index, result) {
  const written = join(dir, `${index}.tmp`);
  writeFileSync(written, JSON.stringify(result));
  renameSync(written, join(dir, `${index}.json`));
}

function startNext() {
  if (next >= commands.length) return;
  const index = next++, { file, args, cwd, set, drop } = commands[index], startedAt = performance.now();
  const env = { ...process.env, ...set };
  for (const name of drop) delete env[name];
  const out = openSync(join(dir, `${index}.out`), "w"), err = openSync(join(dir, `${index}.err`), "w");
  // A group of its own, so that ending it ends whatever it started.
  const child = spawn(file, args, { cwd, env, detached: true, stdio: ["ignore", out, err] });
  closeSync(out);
  closeSync(err);
  running.add(child);
  let settled = false;
  const settle = (result) => {
    if (settled) return;
    settled = true;
    running.delete(child);
    keep(index, { ...result, ms: Math.round(performance.now() - startedAt) });
    startNext();
  };
  child.on("error", (error) => settle({ status: null, signal: null, error: error.message }));
  child.on("exit", (status, signal) => settle({ status, signal }));
}

process.on("SIGTERM", endAll);
process.stdin.on("end", endAll).on("error", endAll).resume();
for (let i = 0; i < width; i++) startNext();
