/**
 * W1-T16015: OBSERVED 2026-12-04, the daily Field Trials refresh ran 04:17Z to 06:05Z. Its GitHub pass renewed the
 * ambient App token until the pass ended, then the renewal stopped; the site import's write proof minted a fresh
 * token scoped to remudero-site and passed, but publish() pushed on the ambient token, which had expired at 05:49Z,
 * and `POST git/trees` failed "gh: Bad credentials (HTTP 401)". The push now runs on the token the proof minted.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { appWriteProof, siteTokenFetch, syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import { ghJson } from "#src/lib/github-transport.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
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

test("W1-T16015: siteTokenFetch runs a push on the given token, never the ambient one", (t) => {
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

/** A real local site whose stage stub stages one field note, as the site's --daily-stage contract does. */
function stagingSite(t: TestContext) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "w1-t16015-site" });
  mkdirSync(join(repo.dir, "data"), { recursive: true });
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, "data", "model-field-note.json"), "null\n");
  writeFileSync(join(repo.dir, "data", "model-field-note-history.json"), JSON.stringify({ releases: [] }));
  writeFileSync(join(repo.dir, "scripts", "import-model-field-note.mjs"), `import { readFileSync, writeFileSync } from "node:fs";
const [flag, candidatePath, summaryPath] = process.argv.slice(2);
if (flag !== "--daily-stage") process.exit(2);
const note = JSON.parse(readFileSync(candidatePath, "utf8"));
writeFileSync("data/model-field-note.json", JSON.stringify(note, null, 2));
writeFileSync(summaryPath, "## Daily field note candidate: " + note.releaseId + "\\n");
console.log(JSON.stringify({ outcome: "staged", releaseId: note.releaseId }));
`);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  return pathToFileURL(repo.dir).href;
}

test("W1-T16015 criterion 1: a staged daily import pushes every site write on the proof's token, end to end", async (t) => {
  const dir = makeTempDir("rmd-site-token-e2e-");
  const calls = join(dir, "calls");
  const ok = (json: string) => `printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n%s' '${json}'`;
  const bin = ghStubPath(`#!/bin/sh\nprintf '%s %s\\n' "$GH_TOKEN" "$(printf '%s' "$*" | tr '\\n' ' ')" >> '${calls}'\ncase "$*" in\n`
    + `  *git/trees*) ${ok('{"sha":"tree1"}')} ;;\n  *git/commits*) ${ok('{"sha":"commit1"}')} ;;\n`
    + `  *pulls\\?head=*) ${ok("[]")} ;;\n`
    + `  *"--method POST"*pulls*) ${ok('{"number":901,"html_url":"https://github.com/craigoley/remudero-site/pull/901"}')} ;;\n`
    + `  *) ${ok("{}")} ;;\nesac\n`);
  // The operator's credential references name a token of their own for every repository; the proof's token still wins.
  mkdirSync(join(dir, "Remudero", "state"), { recursive: true });
  writeFileSync(join(dir, "referenced-token"), "ghs_operator_referenced\n");
  writeFileSync(join(dir, "Remudero", "state", "github-credential-references.json"),
    JSON.stringify({ references: [{ scope: "*", kind: "file", name: join(dir, "referenced-token") }] }));
  const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN, HOME: process.env.HOME };
  process.env.PATH = pathWith(bin);
  process.env.GH_TOKEN = "ghs_ambient_expired_at_0549";
  process.env.HOME = dir;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(bin, ".."), { recursive: true, force: true });
  });
  const note = { releaseId: "fn-2026-12-02-2026-12-04-6b19f82f4dca", asOf: "2026-12-04T04:49:02.000Z" } as unknown as ModelFieldNoteBody;
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(dir, "work"), nowIso: "2026-12-04T06:05:00.000Z",
    exportCandidate: () => ({ state: "candidate", note }) },
  { siteUrl: stagingSite(t), writeProof: async () => ({ ok: true, token: "ghs_site_scoped_fresh" }) });
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  const lines = readFileSync(calls, "utf8").trim().split("\n");
  assert.ok(lines.some((line) => line.includes("git/trees")), lines.join("\n"));
  assert.deepEqual(lines.filter((line) => !line.startsWith("ghs_site_scoped_fresh ")), [], "every site call presents the proof's token");
});
