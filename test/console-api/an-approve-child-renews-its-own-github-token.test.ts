/**
 * AN APPROVE CHILD RENEWS ITS OWN GITHUB TOKEN.
 *
 * The daemon starts `rmd approve` with a copy of its environment. The copied token can be most of an hour old, and the
 * daemon's later renewals never reach the child, so an approve could end on "Invalid username or token". The child's CLI
 * entry leaves a token it was given alone, so the launcher marks this one as a copy and the entry renews it.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { armCliTokenRenewal, COPIED_GH_TOKEN_ENV } from "#src/lib/cli-token-renewal.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const APP = { GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "2", GH_APP_PRIVATE_KEY_PATH: "/nonexistent/key.pem" };
const COPY = { GH_TOKEN: "parent-token", [COPIED_GH_TOKEN_ENV]: "1" };

/** This process as a parent that holds a token of its own. */
function asParent(t: TestContext): void {
  for (const [name, value] of [["GH_TOKEN", "parent-token"], [COPIED_GH_TOKEN_ENV, undefined]] as const) {
    const prior = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
}

/** A tree whose `bin/rmd` writes down the token and the mark it was started with. */
function tree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}approve-token-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "bin"));
  const seen = join(root, "seen");
  writeFileSync(join(root, "bin", "rmd"), `#!/bin/sh\nprintf '%s|%s|%s' "$1" "$GH_TOKEN" "$${COPIED_GH_TOKEN_ENV}" > "${seen}.tmp" && mv "${seen}.tmp" "${seen}"\n`);
  chmodSync(join(root, "bin", "rmd"), 0o755);
  return { root, seen: () => readFileSync(seen, "utf8"), wrote: () => existsSync(seen) };
}

test("an approve child is told that its token is a copy", async (t) => {
  asParent(t);
  const fx = tree(t);
  await ratifyCliGateway(fx.root, join(fx.root, "logs"), { ledgerPath: join(fx.root, "ledger.ndjson"),
    freshTree: (action) => action({ path: fx.root, sha: "a".repeat(40) }) }).approve("P-1");
  assert.equal(fx.seen(), "approve|parent-token|1");
  assert.equal(process.env[COPIED_GH_TOKEN_ENV], undefined, "the parent's own token is not a copy");
});

test("a child started straight from the checkout is told that its token is a copy too", async (t) => {
  asParent(t);
  const fx = tree(t);
  ratifyCliGateway(fx.root, join(fx.root, "logs")).approve("P-1");
  for (let i = 0; i < 200 && !fx.wrote(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(fx.seen(), "approve|parent-token|1");
});

test("a child replaces a copied token with one that it renews itself", async () => {
  const run = (env: NodeJS.ProcessEnv) => armCliTokenRenewal({ cmd: "approve", env, log: () => {},
    refresh: async () => { env.GH_TOKEN = "own-token"; return { ok: true, expiresAtMs: Date.now() + 3_600_000 }; } });
  const given: NodeJS.ProcessEnv = { ...APP, GH_TOKEN: "given" };
  assert.equal(await run(given), "skipped", "control: a token that is not marked is left alone");
  assert.equal(given.GH_TOKEN, "given");
  const child: NodeJS.ProcessEnv = { ...APP, ...COPY };
  assert.equal(await run(child), "armed");
  assert.equal(child.GH_TOKEN, "own-token");
  assert.equal(COPIED_GH_TOKEN_ENV in child, false, "the mark goes no further than this child");
});

test("a child that cannot get its own token goes on with the copy", async () => {
  const failed: NodeJS.ProcessEnv = { ...APP, ...COPY };
  assert.equal(await armCliTokenRenewal({ cmd: "approve", env: failed, log: () => {},
    refresh: async () => ({ ok: false, reason: "private key unreadable" }) }), "armed");
  assert.equal(failed.GH_TOKEN, "parent-token");

  const noApp: NodeJS.ProcessEnv = { ...COPY };
  let mints = 0;
  assert.equal(await armCliTokenRenewal({ cmd: "approve", env: noApp, log: () => {},
    refresh: async () => { mints += 1; return { ok: false }; } }), "skipped");
  assert.equal(noApp.GH_TOKEN, "parent-token");
  assert.equal(mints, 0, "with no GitHub App there is nothing to renew it with");
});
