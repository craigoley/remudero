// W1-T12272 — `rmd gh`'s direct path, `rmd pr-state`'s direct read and the pre-push open-PR body precheck
// give gh the resolver's credential, and the spike and the merge-queue canary ledger a missing one.
//
// Every site is driven through its real spawn into a stub `gh` that records the token it received. The
// resolver lets a stub under the OS temp dir run with no credential, so the "no gh process" test moves
// TMPDIR: there the stub counts as a real gh, and a record of its call means that the site started it.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { runGhDirect } from "#src/lib/gh-read-broker.js";
import {
  GITHUB_CREDENTIAL_MISSING_STEP, GITHUB_CREDENTIAL_REFERENCES_FILENAME, GITHUB_CREDENTIAL_SOURCE_ORDER,
} from "#src/lib/github-credential.js";
import { ghReadCadenceStampPath } from "#src/lib/github-transport.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { prStateCommand } from "#src/lib/pr-state.js";
import { ghStubPath } from "#test/helpers/gh-stub.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const AMBIENT = "ambient-token-w1-t12272";
const WIDE = "wide-token-w1-t12272";
const PER_REPO = "per-repo-token-w1-t12272";
const PROOF_BODY = "## Acceptance\n- the widget keeps its needle | grep: needle-text in widget.txt\n";

type Overrides = Record<string, string | undefined>;

interface Fixture {
  root: string;
  /** Where the stub records the token of its last call. */
  record: string;
  /** An ambient token, plus a reference for acme/widgets and a remudero-wide one that both outrank it. */
  referenced: Overrides;
  /** No source answers, and the stub on PATH counts as a real gh. */
  missing: Overrides;
}

function fixture(t: TestContext): Fixture {
  const root = ownedFixtureDir(t, "gh-call-site-credential").dir;
  const record = join(root, "gh-token.txt");
  const referencedHome = join(root, "referenced-home");
  const bareHome = join(root, "bare-home");
  const elsewhere = join(root, "elsewhere-tmp");
  const stateDir = join(referencedHome, "Remudero", "state");
  for (const dir of [stateDir, bareHome, elsewhere]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(stateDir, GITHUB_CREDENTIAL_REFERENCES_FILENAME), JSON.stringify({ references: [
    { scope: "acme/widgets", kind: "env", name: "RMD_W1_T12272_PER_REPO" },
    { scope: "*", kind: "env", name: "RMD_W1_T12272_WIDE" },
  ] }));
  // gh's stdout is inherited by one site, so the stub answers the precheck's `pulls?head=` read only.
  const reply = join(root, "pulls.json");
  writeFileSync(reply, JSON.stringify([{ body: PROOF_BODY }]));
  const stubDir = ghStubPath(`#!/bin/sh
printf '%s' "$GH_TOKEN" > '${record}'
case "$*" in *'pulls?head='*) cat '${reply}' ;; esac
exit 0
`);
  t.after(() => rmSync(dirname(stubDir), { recursive: true, force: true }));
  const common: Overrides = {
    PATH: `${stubDir}:${process.env.PATH ?? ""}`, GITHUB_TOKEN: undefined, XDG_CONFIG_HOME: undefined, XDG_CACHE_HOME: undefined,
    GH_CONFIG_DIR: join(root, "gh-logged-out"), RMD_GH_CACHE_HOME: join(root, "cache"), NODE_OPTIONS: "",
  };
  return {
    root, record,
    referenced: { ...common, HOME: referencedHome, GH_TOKEN: AMBIENT, RMD_W1_T12272_PER_REPO: PER_REPO, RMD_W1_T12272_WIDE: WIDE },
    missing: { ...common, HOME: bareHome, GH_TOKEN: undefined, TMPDIR: elsewhere },
  };
}

function childEnv(overrides: Overrides): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries({ ...process.env, ...overrides }).filter(([, value]) => value !== undefined));
}

/** The token the stub last received, or `undefined` when no gh process ran; the record is consumed. */
function takeToken(f: Fixture): string | undefined {
  if (!existsSync(f.record)) return undefined;
  const token = readFileSync(f.record, "utf8");
  rmSync(f.record);
  return token;
}

/** What a site's caller can read: its exit code and everything it reported. */
interface Outcome { code: number | null; report: string }

async function directRead(t: TestContext, overrides: Overrides): Promise<Outcome> {
  setProcessEnv(t, overrides);
  const written: string[] = [];
  const stderr = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => written.push(String(chunk)) > 0);
  try {
    return { code: await runGhDirect(["api", "repos/acme/widgets/pulls/7"]), report: written.join("") };
  } finally {
    stderr.mock.restore();
  }
}

async function prStateRead(f: Fixture, t: TestContext, overrides: Overrides): Promise<Outcome> {
  setProcessEnv(t, overrides);
  const written: string[] = [];
  const code = await prStateCommand(["7", "--max-age", "2m"], {
    stateDir: () => f.root,
    readLedger: async function* () {},
    readBroker: undefined, // The production read, whose direct path is under test.
    repository: () => ({ owner: "acme", repo: "widgets" }),
    clock: fixedClock(Date.parse("2026-11-15T10:00:00Z")),
    write: (text) => written.push(text),
    error: (text) => written.push(text),
    env: childEnv(overrides),
  });
  return { code, report: written.join("\n") };
}

/** The pre-push precheck as the hook runs it, for a push that rewords the text the open PR's proof greps for. */
function precheck(t: TestContext, overrides: Overrides): Outcome {
  const repo = gitRepo({ kind: "gh-call-site-precheck", scope: t });
  writeFileSync(join(repo.dir, "widget.txt"), "needle-text\n");
  repo.git("add", "widget.txt");
  repo.git("commit", "--quiet", "-m", "add widget");
  const oldSha = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "widget.txt"), "reworded\n");
  repo.git("commit", "--quiet", "-am", "reword widget");
  const out = node(repo.dir, overrides, "scripts/open-pr-body-proof-precheck.mjs", "--head-ref", "run-x-1", "--old-sha", oldSha,
    "--new-sha", repo.git("rev-parse", "HEAD"), "--remote-url", "https://github.com/acme/widgets.git");
  return { code: out.status, report: out.stdout + out.stderr };
}

function node(cwd: string, overrides: Overrides, script: string, ...args: string[]): SpawnSyncReturns<string> {
  const out = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(REPO_ROOT, script), ...args],
    { cwd, env: childEnv(overrides), encoding: "utf8", timeout: 120_000 });
  assert.ifError(out.error);
  return out;
}

test("W1-T12272 criterion 1: runGhDirect spawns gh with the credential the resolver gives for its arguments, not the ambient one", async (t) => {
  const f = fixture(t);
  const { code, report } = await directRead(t, f.referenced);
  assert.equal(code, 0, report);
  assert.equal(takeToken(f), PER_REPO, "the arguments name acme/widgets, so its own reference answers");
});

test("W1-T12272 criterion 2: the direct read of brokerRead spawns gh with the credential the resolver gives, not the ambient one", async (t) => {
  const f = fixture(t);
  await prStateRead(f, t, f.referenced);
  assert.equal(takeToken(f), WIDE, "a GraphQL read names no repository, so the remudero-wide reference answers");
});

test("W1-T12272 criterion 3: the open-PR body precheck reads the pull request with the credential the resolver gives, not the ambient one", (t) => {
  const f = fixture(t);
  const { code, report } = precheck(t, f.referenced);
  assert.equal(takeToken(f), PER_REPO, report);
  assert.equal(code, 1, report);
  assert.match(report, /NEWLY FALSIFIES 1 proof\(s\) in the open PR's own body \(fresh body\)/, "the body read with it is the one judged");
});

test("W1-T12272 criterion 4: with no credential each site reports every source tried and starts no gh process", async (t) => {
  const f = fixture(t);
  const sites: Record<string, (overrides: Overrides) => Outcome | Promise<Outcome>> = {
    runGhDirect: (overrides) => directRead(t, overrides),
    brokerRead: (overrides) => prStateRead(f, t, overrides),
    // Last, so its stamp check below is about its own read: a refused read spends no slot of the shared read floor.
    precheck: (overrides) => precheck(t, overrides),
  };
  for (const [name, site] of Object.entries(sites)) {
    const { code, report } = await site(f.missing);
    assert.equal(takeToken(f), undefined, `${name}: no gh process ran`);
    assert.match(report, /no GitHub credential for `gh api /, name);
    for (const source of GITHUB_CREDENTIAL_SOURCE_ORDER) assert.match(report, new RegExp(`\\d\\. ${source}: \\S`), `${name}: names ${source}`);
    // The hook never blocks a push on a body it could not read; the two commands fail their caller.
    if (name === "precheck") assert.equal(code, 0, report);
    else assert.notEqual(code, 0, name);
  }
  const stamp = ghReadCadenceStampPath(childEnv(f.missing));
  assert.ok(stamp !== undefined && !existsSync(stamp), "a read that was never made is not stamped");
  // Positive control: the same environment with a token starts the same stub at every site.
  for (const [name, site] of Object.entries(sites)) {
    await site({ ...f.missing, GH_TOKEN: AMBIENT });
    assert.equal(takeToken(f), AMBIENT, `${name}: the stub is reachable`);
  }
});

test("W1-T12272 criterion 5: the spike and the merge-queue canary ledger a missing credential at their first gh call, naming the sources tried", (t) => {
  const f = fixture(t);
  for (const [script, operation] of [["src/spike.ts", "gh repo clone"], ["scripts/merge-queue-canary.mjs", "gh api graphql"]] as const) {
    // Under the TMPDIR the child sees: the live-write guard refuses a ledger outside it.
    const home = join(f.missing.TMPDIR!, operation.replaceAll(" ", "-"));
    const ledgerRoot = join(home, "remudero");
    mkdirSync(join(ledgerRoot, "state"), { recursive: true });
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: ledgerRoot, claudeBin: "/usr/bin/claude" }));
    const out = node(REPO_ROOT, { ...f.missing, HOME: home }, script);
    assert.notEqual(out.status, 0, script);
    assert.match(out.stderr, /no GitHub credential for `gh /, script);
    assert.equal(takeToken(f), undefined, `${script}: no gh process ran`);
    const ledger = join(ledgerRoot, "state", LEDGER_FILENAME);
    assert.ok(existsSync(ledger), `${script}: a ledger row was written`);
    const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((row) => row.step === GITHUB_CREDENTIAL_MISSING_STEP);
    assert.equal(rows.length, 1, `${script}: one row for the one failed call`);
    assert.equal(rows[0]?.operation, operation);
    assert.deepEqual((rows[0]?.sources as { source: string }[]).map((entry) => entry.source), [...GITHUB_CREDENTIAL_SOURCE_ORDER]);
  }
});
