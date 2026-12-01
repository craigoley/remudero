import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { renewClaudeCredentialNatively, openUsageProbeSession, type UsageProbeQueryFn, type UsageProbeSession } from "#src/lib/worker.js";
import {
  CLAUDE_REFRESH_LOCK_NAME,
  refreshClaudeFleetCredentialEarly,
  sharedClaudeCredentialDir,
  type ClaudeFleetEarlyRefresh,
} from "#src/lib/worker-home.js";

/**
 * W1-T15578. On 2026-11-30 a burst of Claude workers met the shared store inside Claude Code's own five-minute
 * refresh window; the store was then written as an empty claudeAiOauth and every Claude spawn fell to another
 * provider. The fleet now has ONE refresher that renews an hour early, under both CLI refresh locks, on a private
 * copy, and publishes only a usable, newer credential. Every token below is a fake.
 */
const HOUR = 60 * 60 * 1000;
const credential = (access: string, refresh: string, expiresAt: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: access, refreshToken: refresh, expiresAt, scopes: ["user:inference"] } });
const EMPTIED = JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0 } });

function fixture(bytes: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t15578-"));
  const realHome = join(root, "home");
  const store = sharedClaudeCredentialDir(realHome);
  mkdirSync(store, { recursive: true, mode: 0o700 });
  writeFileSync(join(store, ".credentials.json"), bytes, { mode: 0o600 });
  const locks = [join(store, CLAUDE_REFRESH_LOCK_NAME), `${realpathSync(store)}.lock`];
  return { root, realHome, store, file: join(store, ".credentials.json"), locks };
}

test("W1-T15578: a store inside its early-refresh margin is renewed once under both CLI refresh locks", async () => {
  const f = fixture(credential("a-old", "r-old", Date.now() + 10 * 60 * 1000));
  try {
    const seen: string[] = [];
    const result = await refreshClaudeFleetCredentialEarly({
      realHome: f.realHome,
      renew: async (stagingDir) => {
        seen.push(stagingDir);
        assert.notEqual(stagingDir, f.store, "the CLI refreshes a private copy, never the shared store");
        for (const lock of f.locks) assert.ok(statSync(lock).isDirectory(), "both CLI refresh locks are held while renewing");
        const copy = JSON.parse(readFileSync(join(stagingDir, ".credentials.json"), "utf8"));
        assert.ok(copy.claudeAiOauth.expiresAt <= Date.now(), "the copy's expiry reads as now, so the CLI refreshes it");
        writeFileSync(join(stagingDir, ".credentials.json"), credential("a-new", "r-new", Date.now() + 8 * HOUR));
      },
    });
    assert.equal(result.kind, "refreshed");
    assert.equal(seen.length, 1);
    assert.equal(JSON.parse(readFileSync(f.file, "utf8")).claudeAiOauth.accessToken, "a-new");
    assert.equal(statSync(f.file).mode & 0o777, 0o600);
    for (const lock of f.locks) assert.equal(existsSync(lock), false, "both locks are released");
    assert.equal(existsSync(seen[0]!), false, "the private copy is removed");
    assert.deepEqual(readdirSync(f.store), [".credentials.json"], "no staged file is left in the store");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: a renewal that leaves an empty credential never replaces the usable store", async () => {
  const before = credential("a-old", "r-old", Date.now() + 10 * 60 * 1000);
  const f = fixture(before);
  try {
    const result = await refreshClaudeFleetCredentialEarly({
      realHome: f.realHome,
      renew: async (stagingDir) => writeFileSync(join(stagingDir, ".credentials.json"), EMPTIED),
    });
    assert.deepEqual(result, { kind: "refused", reasonClass: "credential-file-empty" });
    assert.equal(readFileSync(f.file, "utf8"), before, "the usable store keeps its bytes");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: a held CLI refresh lock makes the early refresher stand down without renewing", async () => {
  for (const which of [0, 1]) {
    const f = fixture(credential("a-old", "r-old", Date.now() + 10 * 60 * 1000));
    try {
      mkdirSync(f.locks[which]!);
      let renewed = 0;
      const result = await refreshClaudeFleetCredentialEarly({ realHome: f.realHome, renew: async () => { renewed++; } });
      assert.deepEqual(result, { kind: "busy" });
      assert.equal(renewed, 0);
      assert.ok(existsSync(f.locks[which]!), "a peer's lock is never removed");
      assert.equal(existsSync(f.locks[1 - which]!), false, "a lock this refresher took is released");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("W1-T15578: a store outside its early-refresh margin is left alone", async () => {
  const expiresAt = Date.now() + 3 * HOUR;
  const f = fixture(credential("a-old", "r-old", expiresAt));
  try {
    let renewed = 0;
    const result = await refreshClaudeFleetCredentialEarly({ realHome: f.realHome, renew: async () => { renewed++; } });
    assert.deepEqual(result, { kind: "fresh", expiresAtMs: expiresAt });
    assert.equal(renewed, 0);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: the early refresher touches its locks faster than the CLI's dead-holder takeover", async () => {
  const f = fixture(credential("a-old", "r-old", Date.now() + 10 * 60 * 1000));
  try {
    const touched: number[] = [];
    const result = await refreshClaudeFleetCredentialEarly({
      realHome: f.realHome,
      heartbeatMs: 10,
      renew: async (stagingDir) => {
        for (const lock of f.locks) utimesSync(lock, new Date(0), new Date(0));
        await new Promise((resolve) => setTimeout(resolve, 80));
        for (const lock of f.locks) touched.push(statSync(lock).mtimeMs);
        writeFileSync(join(stagingDir, ".credentials.json"), credential("a-new", "r-new", Date.now() + 8 * HOUR));
      },
    });
    assert.equal(result.kind, "refreshed");
    assert.equal(touched.length, 2);
    for (const mtimeMs of touched) assert.ok(mtimeMs > Date.now() - 60_000, "a held lock's mtime keeps moving");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: a store that gained a newer credential during renewal is kept and the rotated copy is retained", async () => {
  const f = fixture(credential("a-old", "r-old", Date.now() + 10 * 60 * 1000));
  const newer = credential("a-other", "r-other", Date.now() + 9 * HOUR);
  try {
    const result = await refreshClaudeFleetCredentialEarly({
      realHome: f.realHome,
      renew: async (stagingDir) => {
        writeFileSync(f.file, newer);
        writeFileSync(join(stagingDir, ".credentials.json"), credential("a-new", "r-new", Date.now() + 8 * HOUR));
      },
    });
    assert.equal(result.kind, "kept-newer-store");
    assert.equal(readFileSync(f.file, "utf8"), newer, "the newer store is never overwritten");
    const retained = (result as Extract<ClaudeFleetEarlyRefresh, { kind: "kept-newer-store" }>).retainedCopy;
    assert.equal(dirname(retained), dirname(f.store), "the rotated copy is kept beside the store");
    assert.equal(JSON.parse(readFileSync(join(retained, ".credentials.json"), "utf8")).claudeAiOauth.refreshToken, "r-new");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: a rotated credential is published even when the store changed under the renewal", async () => {
  for (const changed of [EMPTIED, credential("a-older", "r-older", Date.now() + 20 * 60 * 1000)]) {
    const f = fixture(credential("a-old", "r-old", Date.now() + 10 * 60 * 1000));
    try {
      const result = await refreshClaudeFleetCredentialEarly({
        realHome: f.realHome,
        renew: async (stagingDir) => {
          writeFileSync(f.file, changed);
          writeFileSync(join(stagingDir, ".credentials.json"), credential("a-new", "r-new", Date.now() + 8 * HOUR));
        },
      });
      assert.equal(result.kind, "refreshed");
      assert.equal(JSON.parse(readFileSync(f.file, "utf8")).claudeAiOauth.refreshToken, "r-new", "the rotated token is never lost");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  }
});

test("W1-T15578: a renewal that throws after rotating the copy still publishes the rotated credential", async () => {
  const f = fixture(credential("a-old", "r-old", Date.now() + 10 * 60 * 1000));
  try {
    const result = await refreshClaudeFleetCredentialEarly({
      realHome: f.realHome,
      renew: async (stagingDir) => {
        writeFileSync(join(stagingDir, ".credentials.json"), credential("a-new", "r-new", Date.now() + 8 * HOUR));
        throw new Error("the session failed after the CLI saved");
      },
    });
    assert.equal(result.kind, "refreshed");
    assert.equal(JSON.parse(readFileSync(f.file, "utf8")).claudeAiOauth.refreshToken, "r-new");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: the real native renewal is refused under the test runner and leaves the store untouched", async () => {
  const before = credential("a-old", "r-old", Date.now() + 10 * 60 * 1000);
  const f = fixture(before);
  try {
    const result = await refreshClaudeFleetCredentialEarly({
      realHome: f.realHome,
      renew: (stagingDir) => renewClaudeCredentialNatively(stagingDir),
    });
    assert.deepEqual(result, { kind: "refused", reasonClass: "renewal-failed" });
    assert.equal(readFileSync(f.file, "utf8"), before);
    assert.deepEqual(readdirSync(dirname(f.store)).sort(), ["claude"], "no copy or lock is left beside the store");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T15578: the native renewal points both Claude config directories at the private copy", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t15578-native-"));
  try {
    writeFileSync(join(root, ".credentials.json"), credential("a-old", "r-old", Date.now()));
    let env: NodeJS.ProcessEnv | undefined;
    let closed = 0;
    const runQuery: UsageProbeQueryFn = ({ options }) => {
      env = options.env;
      return {
        initializationResult: async () => {
          writeFileSync(join(root, ".credentials.json"), credential("a-new", "r-new", Date.now() + 8 * HOUR));
        },
        return: async () => { closed++; },
      } satisfies UsageProbeSession;
    };
    await renewClaudeCredentialNatively(root, runQuery);
    assert.equal(env?.CLAUDE_CONFIG_DIR, root);
    assert.equal(env?.CLAUDE_SECURESTORAGE_CONFIG_DIR, root);
    assert.equal(closed, 1, "the renewal session is torn down");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15578: the usage probe runs the early refresher before it reads usage", async () => {
  const f = fixture(credential("a-old", "r-old", Date.now() + 3 * HOUR));
  try {
    for (const fail of [false, true]) {
      const order: string[] = [];
      const outcomes: ClaudeFleetEarlyRefresh[] = [];
      const runQuery: UsageProbeQueryFn = () => ({
        initializationResult: async () => { order.push("initialized"); },
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => { order.push("usage"); return {}; },
        return: async () => undefined,
      });
      const session = openUsageProbeSession(runQuery, {
        platform: "linux",
        realHome: f.realHome,
        earlyRefresh: async () => {
          order.push("refresh");
          if (fail) throw new Error("boom");
          return { kind: "fresh", expiresAtMs: 1 };
        },
        onEarlyRefresh: (outcome) => outcomes.push(outcome),
      });
      await session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET!();
      await session.return?.();
      assert.deepEqual(order, ["refresh", "initialized", "usage"]);
      assert.deepEqual(outcomes, [fail ? { kind: "refused", reasonClass: "early-refresh-threw" } : { kind: "fresh", expiresAtMs: 1 }]);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
