import { spawn } from "node:child_process";
import { mkdirSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  ghArgvBucketHint, ghArgvIsWrite, ghReadCadenceStampPath, ghReadCadenceWindowS,
  readGhReadCadenceStampMs,
} from "../src/lib/github-transport.ts";
import { isMainModule } from "./lib/argv.mjs";

export async function ghWhenEligible(argv, env = process.env) {
  if (argv[0] !== "--" || argv.length < 2) {
    console.error("usage: node --import tsx scripts/gh-when-eligible.mjs -- <gh args>");
    return 2;
  }
  const args = argv.slice(1);
  if (ghArgvIsWrite(args) || (args[0] === "auth" && args[1] !== "status")) {
    console.error("gh-when-eligible: read-only; write-shaped and auth mutation calls are refused before waiting");
    return 2;
  }
  const stamp = ghReadCadenceStampPath(env, ghArgvBucketHint(args));
  if (stamp === undefined) {
    console.error("gh-when-eligible: no shared read stamp cache root is available");
    return 2;
  }
  const windowMs = ghReadCadenceWindowS(env) * 1000;
  const previous = readGhReadCadenceStampMs(stamp);
  const eligible = (previous ?? 0) + windowMs;
  // Account for the shared stamp reader's rounded mtime without exceeding the one-window cap.
  const waitMs = Math.min(windowMs, Math.max(0, eligible + 1 - Date.now()));
  if (waitMs > 0) {
    console.error(`gh-when-eligible: waiting until ${new Date(eligible).toISOString()} for one read`);
    await setTimeout(waitMs);
  }
  const lock = `${stamp}.lock`;
  const refuse = (reason) => {
    const next = (readGhReadCadenceStampMs(stamp) ?? 0) + windowMs;
    console.error(`gh-when-eligible: ${reason}; next eligible at ${new Date(next).toISOString()}`);
    return 75;
  };
  mkdirSync(dirname(stamp), { recursive: true });
  try {
    mkdirSync(lock);
  } catch (error) {
    if (error.code === "EEXIST") return refuse("another reader holds the admission lock");
    throw error;
  }
  try {
    const current = readGhReadCadenceStampMs(stamp);
    if ((current !== undefined && current !== previous) || (current ?? 0) + windowMs > Date.now()) {
      return refuse("the read slot moved; the bounded wait is over");
    }
    writeFileSync(stamp, "");
  } finally {
    rmdirSync(lock);
  }
  return await new Promise((resolve, reject) => {
    const child = spawn("gh", args, { env, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = await ghWhenEligible(process.argv.slice(2));
  } catch (error) {
    console.error(`gh-when-eligible: ${error.message}`);
    process.exitCode = 1;
  }
}
