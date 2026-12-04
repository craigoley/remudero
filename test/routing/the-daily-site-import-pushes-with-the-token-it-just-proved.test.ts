/**
 * W1-T16015: OBSERVED 2026-12-04, the daily Field Trials refresh ran 04:17Z to 06:05Z. Its GitHub pass renewed the
 * ambient App token until the pass ended, then the renewal stopped; the site import's write proof minted a fresh
 * token scoped to remudero-site and passed, but publish() pushed on the ambient token, which had expired at 05:49Z,
 * and `POST git/trees` failed "gh: Bad credentials (HTTP 401)". The push now runs on the token the proof minted.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appWriteProof, siteTokenFetch } from "#src/lib/field-trials-site-import.js";
import { ghJson } from "#src/lib/github-transport.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghStubPath, pathWith } from "#test/helpers/gh-stub.js";

/** A real `gh` stand-in on PATH that answers one REST write and records the GH_TOKEN it was spawned with. */
function recordingGh(t: { after: (fn: () => void) => void }) {
  const dir = makeTempDir("rmd-site-token-");
  const seen = join(dir, "seen-token");
  const bin = ghStubPath(`#!/bin/sh\nprintf '%s' "$GH_TOKEN" > '${seen}'\n`
    + `printf 'HTTP/2.0 201 Created\\r\\nContent-Type: application/json\\r\\n\\r\\n{"sha":"tree1"}'\n`);
  const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN };
  process.env.PATH = pathWith(bin);
  process.env.GH_TOKEN = "ghs_ambient_expired_at_0549";
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(bin, ".."), { recursive: true, force: true });
  });
  return { seen: () => readFileSync(seen, "utf8") };
}

test("W1-T16015 criterion 1: the site push runs on the token the write proof minted, never the ambient one", (t) => {
  const gh = recordingGh(t);
  const answer = siteTokenFetch("ghs_site_scoped_fresh")(["api", "--method", "POST", "repos/craigoley/remudero-site/git/trees",
    "-f", "base_tree=abc"]) as { sha?: string };
  assert.equal(answer.sha, "tree1");
  assert.equal(gh.seen(), "ghs_site_scoped_fresh");
});

test("W1-T16015: ghJson with no explicit env still presents the ambient token", (t) => {
  const gh = recordingGh(t);
  ghJson(["api", "--method", "POST", "repos/craigoley/remudero-site/git/trees", "-f", "base_tree=abc"]);
  assert.equal(gh.seen(), "ghs_ambient_expired_at_0549");
});

test("W1-T16015: the production proof hands its minted token on, and a proof without one keeps the plain transport", async () => {
  const env = { GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "2", GH_APP_PRIVATE_KEY_PATH: "/k.pem" };
  const proof = await appWriteProof(env, async () => ({ ok: true, token: "ghs_minted", repositories: ["remudero-site"],
    permissions: { contents: "write", pull_requests: "write" } }))("craigoley/remudero-site");
  assert.deepEqual(proof, { ok: true, token: "ghs_minted" });
  assert.equal(siteTokenFetch(undefined), ghJson);
});
