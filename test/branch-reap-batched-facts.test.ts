import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  decideAutomaticBranchReap,
  nextMergedHeadCache,
  readAutomaticBranchReapState,
  readNamedInSource,
  readRemoteBranchTips,
  readTipInMainMembership,
  tipInMainFor,
  writeAutomaticBranchReapState,
} from "#src/lib/branch-reaper.js";
import { reapBranchesCommandAsync } from "#src/run-task.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

test("a restart with an unchanged branch set does not rerun the branch reap", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-state-`));
  try {
    const path = join(root, "state", "branch-reap-state.repo.json");
    const first = decideAutomaticBranchReap({}, ["main", "old"], 1_000);
    assert.equal(first.fire, true);
    writeAutomaticBranchReapState(path, { lastRunAtMs: 1_000, lastBranchFingerprint: first.branchFingerprint });
    const afterRestart = readAutomaticBranchReapState(path);
    assert.equal(decideAutomaticBranchReap(afterRestart, ["old", "main"], 1_001).fire, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unreadable branch reap state fires a first pass", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-unreadable-`));
  try {
    const path = join(root, "branch-reap-state.json");
    writeFileSync(path, "not JSON");
    assert.deepEqual(readAutomaticBranchReapState(path), {});
    assert.equal(decideAutomaticBranchReap(readAutomaticBranchReapState(path), ["main", "old"], 1_000).reason, "first-pass");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a persisted merged-head cache keeps only string shas", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-cache-`));
  try {
    const path = join(root, "branch-reap-state.json");
    writeFileSync(path, JSON.stringify({
      lastRunAtMs: 1_000,
      mergedHeadShas: { merged: "tip-merged", malformed: 42 },
    }));
    assert.deepEqual(readAutomaticBranchReapState(path), {
      lastRunAtMs: 1_000,
      mergedHeadShas: { merged: "tip-merged" },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function batchExec(names: readonly string[], calls: string[][], headAnswer = ""): (cmd: string, args: string[]) => string {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "gh") return args.join(" ").includes("head=") ? headAnswer : "";
    if (args[0] === "ls-remote") return names.map((name) => `tip-${name}\trefs/heads/${name}`).join("\n");
    if (args[0] === "for-each-ref") return args.includes("--merged=origin/main")
      ? "origin/main\n"
      : names.map((name) => `origin/${name}\ttip-${name}\t1`).join("\n");
    if (args[0] === "grep" && (args.includes("-F") || args.includes("-P"))) throw Object.assign(new Error("no source match"), { status: 1 });
    if (args[0] === "grep" && args.includes("-E")) return "";
    return "";
  };
}

test("the branch reap reads local facts in a fixed number of git calls", async () => {
  const counts: number[] = [];
  for (const size of [2, 8]) {
    const names = ["main", ...Array.from({ length: size - 1 }, (_, i) => `old-${i}`)];
    const calls: string[][] = [];
    const cache = new Map(names.map((name) => [name, `tip-${name}`]));
    await reapBranchesCommandAsync([], { exec: batchExec(names, calls), mergedHeadShaCache: cache, quiet: true });
    counts.push(calls.filter(([cmd]) => cmd === "git").length);
  }
  assert.deepEqual(counts, [counts[0], counts[0]], "the git fact reads cannot grow with branch count");
  assert.ok(counts[0] >= 4, "the control saw the remote listing and three batched local reads");
});

test("batched branch facts equal the per-branch facts", () => {
  const calls: string[][] = [];
  const exec = (cmd: string, args: string[]): string => {
    calls.push([cmd, ...args]);
    if (args[0] === "for-each-ref") return args.includes("--merged=origin/main")
      ? "origin/main\norigin/merged\n"
      : "origin/main\tsha-main\t1\norigin/merged\tsha-merged\t2\norigin/unique\tsha-unique\t3\n";
    if (args[0] === "grep") return "src/lib/where.ts:1:unique\n";
    return "";
  };
  const tips = readRemoteBranchTips(exec);
  const merged = readTipInMainMembership(exec);
  const named = readNamedInSource(exec, ["merged", "unique", "unfetched"]);
  assert.deepEqual(["merged", "unique", "unfetched"].map((name) => tipInMainFor(name, tips, merged)), [true, false, "unknown"]);
  assert.deepEqual([...named], ["unique"]);
  assert.equal(tips.get("merged")?.sha, "sha-merged");
  assert.equal(calls.filter(([, verb]) => verb === "for-each-ref").length, 2);
  assert.equal(calls.filter(([, verb]) => verb === "grep").length, 1);
});

test("a cached merged verdict skips the per-head pull request read", async () => {
  const calls: string[][] = [];
  let nextCache: Readonly<Record<string, string>> | undefined;
  await reapBranchesCommandAsync([], {
    exec: batchExec(["main", "old"], calls),
    mergedHeadShaCache: new Map([["old", "tip-old"]]),
    onMergedHeadCacheUpdate: (next) => { nextCache = next; },
    quiet: true,
  });
  assert.equal(calls.some(([cmd, ...args]) => cmd === "gh" && args.join(" ").includes("head=") && args.join(" ").includes("old")), false);
  assert.equal(nextCache?.old, "tip-old");
});

test("a reopened pull request head survives a cached verdict", async () => {
  const cache = nextMergedHeadCache([
    { name: "reopened", prState: "closed" },
    { name: "actually-merged", prState: "merged" },
  ], new Map([["reopened", "tip-reopened"], ["actually-merged", "tip-merged"]]));
  assert.deepEqual(cache, { "actually-merged": "tip-merged" }, "closed is mutable and must never be cached");
  const calls: string[][] = [];
  let nextCache: Readonly<Record<string, string>> | undefined;
  await reapBranchesCommandAsync([], {
    exec: batchExec(["main", "reopened"], calls, "open\tfalse"),
    mergedHeadShaCache: new Map(Object.entries(cache)),
    onMergedHeadCacheUpdate: (next) => { nextCache = next; },
    quiet: true,
  });
  assert.ok(calls.some(([cmd, ...args]) => cmd === "gh" && args.join(" ").includes("head=")), "reopened PR is read again");
  assert.equal(nextCache?.reopened, undefined, "an open PR never enters the immutable merged cache");
});

test("a cached no-pull-request verdict skips the per-head pull request read", async () => {
  const calls: string[][] = [];
  let nextNone: Readonly<Record<string, string>> | undefined;
  await reapBranchesCommandAsync([], {
    exec: batchExec(["main", "old"], calls),
    noPrHeadShaCache: new Map([["old", "tip-old"]]),
    onNoPrHeadCacheUpdate: (next) => { nextNone = next; },
    quiet: true,
  });
  const perHead = calls.filter(([cmd, ...args]) => cmd === "gh" && args.join(" ").includes("head="));
  assert.equal(perHead.some((c) => c.join(" ").includes("old")), false, "a proven no-PR head at the same tip is not re-read");
  assert.ok(calls.some(([cmd, ...args]) => cmd === "gh" && args.join(" ").includes("state=all&per_page=100&page=1")), "the control: the bulk walk still ran");
  assert.equal(nextNone?.old, "tip-old");
});

test("a moved tip re-reads a cached no-pull-request head", async () => {
  const calls: string[][] = [];
  let nextNone: Readonly<Record<string, string>> | undefined;
  await reapBranchesCommandAsync([], {
    exec: batchExec(["main", "old"], calls),
    noPrHeadShaCache: new Map([["old", "tip-before-push"]]),
    onNoPrHeadCacheUpdate: (next) => { nextNone = next; },
    quiet: true,
  });
  assert.ok(calls.some(([cmd, ...args]) => cmd === "gh" && args.join(" ").includes("head=") && args.join(" ").includes("old")));
  assert.equal(nextNone?.old, "tip-old", "the fresh per-head none is cached at the new tip");
});

test("a head that gains a pull request outranks a cached no-pull-request verdict", async () => {
  const calls: string[][] = [];
  const base = batchExec(["main", "old"], calls);
  let nextNone: Readonly<Record<string, string>> | undefined;
  await reapBranchesCommandAsync([], {
    exec: (cmd, args) => (cmd === "gh" && args.join(" ").includes("&page=1") ? (calls.push([cmd, ...args]), "old\topen\tfalse") : base(cmd, args)),
    noPrHeadShaCache: new Map([["old", "tip-old"]]),
    onNoPrHeadCacheUpdate: (next) => { nextNone = next; },
    quiet: true,
  });
  assert.ok(nextNone, "the pass reported its cache");
  assert.equal(nextNone.old, undefined, "the bulk walk's open PR drops the stale no-PR entry");
});

test("a failed bulk pull request walk keeps the no-pull-request cache", async () => {
  const calls: string[][] = [];
  const base = batchExec(["main", "old"], calls);
  let updated = false;
  await reapBranchesCommandAsync([], {
    exec: (cmd, args) => {
      if (cmd === "gh") throw new Error("gh unavailable");
      return base(cmd, args);
    },
    noPrHeadShaCache: new Map([["old", "tip-old"]]),
    onNoPrHeadCacheUpdate: () => { updated = true; },
    quiet: true,
  });
  assert.equal(updated, false, "every head read open, which proves nothing about none");
});

test("a persisted no-pull-request cache keeps only string shas", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-none-cache-`));
  try {
    const path = join(root, "branch-reap-state.json");
    writeFileSync(path, JSON.stringify({ noPrHeadShas: { none: "tip-none", malformed: 7 } }));
    assert.deepEqual(readAutomaticBranchReapState(path), { noPrHeadShas: { none: "tip-none" } });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
