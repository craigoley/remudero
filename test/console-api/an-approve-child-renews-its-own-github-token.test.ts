/**
 * AN APPROVE CHILD RENEWS ITS OWN GITHUB TOKEN.
 *
 * The daemon starts `rmd approve` with a copy of its environment. The copied token can be most of an hour old, and the
 * daemon's later renewals never reach the child, so a long approve could end on "Invalid username or token". The child's
 * CLI entry renews a token only when it was given none, so the launcher blanks the copy when a GitHub App is configured.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { armCliTokenRenewal, ownTokenChildEnv } from "#src/lib/cli-token-renewal.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const APP = { GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "2", GH_APP_PRIVATE_KEY_PATH: "/nonexistent/key.pem" };

function setEnv(t: TestContext, vars: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(vars)) {
    const prior = process.env[name];
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
    t.after(() => { if (prior === undefined) delete process.env[name]; else process.env[name] = prior; });
  }
}

/** A tree whose `bin/rmd` writes down the token it was started with, as the real child would read it. */
function tree(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}approve-token-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "bin"));
  const seen = join(root, "seen");
  writeFileSync(join(root, "bin", "rmd"), `#!/bin/sh\nprintf '%s|%s|%s' "$1" "$GH_TOKEN" "$GH_APP_ID" > "${seen}.tmp" && mv "${seen}.tmp" "${seen}"\n`);
  chmodSync(join(root, "bin", "rmd"), 0o755);
  return { root, seen: () => readFileSync(seen, "utf8"), wrote: () => existsSync(seen) };
}

const gatewayOf = (root: string) => ratifyCliGateway(root, join(root, "logs"), { ledgerPath: join(root, "ledger.ndjson"),
  freshTree: (action) => action({ path: root, sha: "a".repeat(40) }) });

test("an approve child is started without its parent's token, and with the App that mints its own", async (t) => {
  setEnv(t, { ...APP, GH_TOKEN: "parent-token" });
  const fx = tree(t);
  await gatewayOf(fx.root).approve("P-1");
  assert.equal(fx.seen(), "approve||1");
  assert.equal(process.env.GH_TOKEN, "parent-token", "the parent keeps its own token");
});

test("a child started straight from the checkout gets no copy of the token either", async (t) => {
  setEnv(t, { ...APP, GH_TOKEN: "parent-token" });
  const fx = tree(t);
  ratifyCliGateway(fx.root, join(fx.root, "logs")).approve("P-1");
  for (let i = 0; i < 200 && !fx.wrote(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(fx.seen(), "approve||1");
});

test("with no GitHub App configured a child keeps the token it was given", async (t) => {
  setEnv(t, { GH_APP_ID: undefined, GH_APP_INSTALLATION_ID: undefined, GH_APP_PRIVATE_KEY_PATH: undefined, GH_TOKEN: "personal-token" });
  const fx = tree(t);
  await gatewayOf(fx.root).approve("P-1");
  assert.equal(fx.seen(), "approve|personal-token|");
  assert.deepEqual(ownTokenChildEnv({ GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "2" }), {}, "half an App cannot mint, so the copy is kept");
});

test("the environment a child is given makes its entry arm the renewal loop", async () => {
  const parent: NodeJS.ProcessEnv = { ...APP, GH_TOKEN: "parent-token" };
  const run = (env: NodeJS.ProcessEnv) => armCliTokenRenewal({ cmd: "approve", env, log: () => {},
    refresh: async () => { env.GH_TOKEN = "own-token"; return { ok: true, expiresAtMs: Date.now() + 3_600_000 }; } });
  assert.equal(await run({ ...parent }), "skipped", "control: a copied token is never renewed");
  const child: NodeJS.ProcessEnv = { ...parent, ...ownTokenChildEnv(parent) };
  assert.equal(await run(child), "armed");
  assert.equal(child.GH_TOKEN, "own-token");
});
