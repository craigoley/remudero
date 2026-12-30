/**
 * W1-T19008: `rmd approve <task>` and `rmd release <task>` append the release to this host's own ledger, which only a daemon on
 * that state root reads. On a host whose daemon was retired they printed success and nothing was ever dispatched. These cases
 * drive the two real commands over a real state root.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { DAEMON_GONE_AFTER_MS, goneDaemonLastSeen } from "#src/lib/daemon-health.js";
import type { RatifyGateway } from "#src/lib/inbox.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { writeLedger, type LedgerRotationFixture } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { escalateIntoPrivate } from "#test/helpers/private-escalation-route.js";
import { approveCommand, releaseCommand } from "#test/helpers/run-task-test.js";

escalateIntoPrivate("craigoley/remudero");

const PARKED = "W1-T9950";
const ASKS = [`verify-human:${PARKED}`, `machine-judge:${PARKED}`];
const ISSUE_URL = "https://github.com/craigoley/remudero/issues/4242";
const HOUR = 60 * 60_000;

type Row = Record<string, unknown>;
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const coldThrough = (ts: string): string => `${JSON.stringify({ archive: "ledger.moved.ndjson.gz", last_ts: ts })}\n`;
const daemonRow = (ts: string, step = "daemon.tick"): Row => ({ ts, run_id: "DAEMON-1", step });

function host(t: TestContext, rows: Row[], opts: { ask?: string; reframed?: boolean; goneCheckout?: boolean; rotations?: LedgerRotationFixture[]; coldIndex?: string } = {}) {
  const { dir: home } = ownedFixtureDir(t, "unread-state-root");
  const root = join(home, "Remudero");
  const stateDir = join(root, "state");
  mkdirSync(join(root, "plan"), { recursive: true });
  const planPath = join(root, "plan", "tasks.yaml");
  writeFileSync(planPath, [`- id: ${PARKED}`, '  title: "A parked record that needs a person"', "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: human", "  status: queued", "  attempts: 0", ""].join("\n"));
  const ledger = writeLedger(rows, { dir: stateDir, rotations: opts.rotations });
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: opts.ask ?? ASKS[0], summary: "s", evidenceAnchors: [],
    ...(opts.reframed ? { reframeHistory: [{ feedback: "split it", at: "2026-12-20T00:00:00.000Z" }] } : {}) }] }));
  if (opts.coldIndex !== undefined) {
    mkdirSync(join(stateDir, "ledger-cold"));
    writeFileSync(join(stateDir, "ledger-cold", "index.ndjson"), opts.coldIndex);
  }
  if (opts.goneCheckout) {
    writeFileSync(join(stateDir, "daemon-target.json"),
      JSON.stringify({ owner: "acme", repo: "widgets", isSelf: false, checkoutRoot: join(home, "deleted-checkout") }));
  }
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/usr/bin/true", root }));

  const gateway: RatifyGateway = { createRatificationBranch: () => "b", openPlanPr: () => "https://github.com/acme/remudero/pull/1", writeSkillFile: () => "b" };
  const before = readFileSync(ledger.path, "utf8");
  const run = async (command: () => Promise<number>): Promise<{ code: number; said: string; gh: string[] }> => {
    const said: string[] = [];
    for (const name of ["log", "error"] as const) t.mock.method(console, name, (line: unknown) => void said.push(String(line)));
    const saved = { home: process.env.HOME, argv: process.argv };
    process.env.HOME = home;
    // `rmd release` finds its plan by argv, as an operator names one checkout.
    if (!opts.goneCheckout) process.argv = [...process.argv.slice(0, 2), "--repo-root", root];
    try {
      const routes = [{ when: "search/issues", stdout: '{"total_count":0,"items":[]}' }, { when: "pulls?state=open", stdout: "[]" }, { when: "issue close", stdout: "" }];
      let gh: string[] = [];
      const code = await withGhShim(routes, async (shim) => {
        const exit = await withLiveWritesAllowed(command);
        gh = shim.calls();
        return exit;
      });
      return { code, said: said.join("\n"), gh };
    } finally {
      process.argv = saved.argv;
      if (saved.home === undefined) delete process.env.HOME;
      else process.env.HOME = saved.home;
      t.mock.restoreAll();
    }
  };
  return {
    root,
    approve: (id: string) => run(() => approveCommand([id], { config: { claudeBin: "/usr/bin/true", root } as never, gateway, github: fakeGitHub(),
      draftBatch: async () => [], ...(opts.goneCheckout ? {} : { planPath }) })),
    release: () => run(() => releaseCommand([PARKED, "--reason", "the block is fixed"])),
    rows: (step: string): Row[] => readFileSync(ledger.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row).filter((row) => row.step === step),
    assertNothingWritten: (label: string) => {
      assert.equal(readFileSync(ledger.path, "utf8"), before, `${label}: no ledger row`);
      for (const file of ["operator-releases.json", "inbox-threads.jsonl"]) assert.equal(existsSync(join(stateDir, file)), false, `${label}: no ${file}`);
    },
  };
}

function assertRefused(answer: { code: number; said: string }, root: string, lastSeen: string, label: string): void {
  assert.equal(answer.code, 1, `${label}: ${answer.said}`);
  assert.ok(answer.said.includes(root), `${label} names the state root: ${answer.said}`);
  assert.ok(answer.said.includes(lastSeen), `${label} names the last daemon time: ${answer.said}`);
  assert.match(answer.said, /no daemon reads the state root/, label);
  assert.match(answer.said, /Approve in the Console, or run this command on the fleet's host/, label);
  assert.doesNotMatch(answer.said, /RELEASED|breaker released/, label);
}

test("W1-T19008 criterion 1: an approve into a state root no daemon reads is refused", async (t) => {
  const lastSeen = ago(25 * HOUR);
  for (const id of [PARKED, ...ASKS]) {
    const h = host(t, [daemonRow(ago(90 * HOUR)), daemonRow(lastSeen)], { ask: id === PARKED ? undefined : id });
    assertRefused(await h.approve(id), h.root, lastSeen, id);
    h.assertNothingWritten(id);
  }
  const movedLongAgo = host(t, [daemonRow(lastSeen)], { coldIndex: coldThrough(ago(48 * HOUR)) });
  assertRefused(await movedLongAgo.approve(PARKED), movedLongAgo.root, lastSeen, "an archive moved off the host before the last day");
});

test("W1-T19008 criterion 2: a breaker release into a state root no daemon reads is refused", async (t) => {
  const lastSeen = ago(25 * HOUR);
  const h = host(t, [{ step: "dispatch.circuit_broken.escalated", task_id: PARKED, repo: "remudero", issue_url: ISSUE_URL }, daemonRow(lastSeen)]);
  const answer = await h.release();
  assertRefused(answer, h.root, lastSeen, "release");
  h.assertNothingWritten("release");
  assert.deepEqual(answer.gh, [], "no issue is closed");
});

test("W1-T19008 criterion 3: a deleted target checkout gives the refusal, not a stack trace", async (t) => {
  const lastSeen = ago(25 * HOUR);
  for (const id of [PARKED, ...ASKS]) {
    const h = host(t, [daemonRow(lastSeen)], { ask: id === PARKED ? undefined : id, goneCheckout: true });
    assertRefused(await h.approve(id), h.root, lastSeen, id);
    h.assertNothingWritten(id);
  }
});

test("W1-T19008 criterion 4: invariant:live-and-fresh-state-unchanged", async (t) => {
  const now = Date.now();
  const at = (ms: number) => [daemonRow(new Date(now - ms).toISOString())];
  assert.equal(goneDaemonLastSeen(at(DAEMON_GONE_AFTER_MS), now), undefined, "a day old is not more than a day old");
  assert.equal(goneDaemonLastSeen(at(DAEMON_GONE_AFTER_MS + 1), now), new Date(now - DAEMON_GONE_AFTER_MS - 1).toISOString());
  assert.equal(goneDaemonLastSeen([{ ts: ago(90 * HOUR), step: "run.start" }], now), undefined, "another step is no daemon evidence");

  const escalated = { step: "dispatch.circuit_broken.escalated", task_id: PARKED, repo: "remudero", issue_url: ISSUE_URL };
  const oldBoot = daemonRow(ago(90 * HOUR), "daemon.boot");
  const states: Array<{ name: string; rows: Row[]; rotations?: LedgerRotationFixture[]; coldIndex?: string }> = [
    { name: "no daemon row", rows: [] },
    { name: "a recent daemon row", rows: [oldBoot, daemonRow(ago(23 * HOUR))] },
    // Rotation retains the boot row and archives the ticks.
    { name: "a recent daemon row in the newest archive", rows: [oldBoot], rotations: [{ at: ago(HOUR), rows: [oldBoot, daemonRow(ago(HOUR))], gz: true }] },
    { name: "an archive of the last day moved off the host", rows: [oldBoot], coldIndex: coldThrough(ago(HOUR)) },
    { name: "an unreadable index of the moved archives", rows: [oldBoot], coldIndex: "torn\n" },
  ];
  for (const { name, rows, rotations, coldIndex } of states) {
    for (const id of [PARKED, ...ASKS]) {
      const h = host(t, rows, { ask: id === PARKED ? undefined : id, rotations, coldIndex });
      const { code, said } = await h.approve(id);
      assert.equal(code, 0, `${name}, ${id}: ${said}`);
      assert.match(said, new RegExp(`${PARKED} RELEASED`), `${name}, ${id}`);
      assert.equal(h.rows("ratify.approved").filter((row) => row.released === "verify-human").length, 1, `${name}, ${id}`);
    }
    const h = host(t, [...rows, escalated], { rotations, coldIndex });
    const { code, said, gh } = await h.release();
    assert.equal(code, 0, `${name}, release: ${said}`);
    assert.equal(h.rows("dispatch.breaker_released").length, 1, name);
    assert.equal(gh.filter((call) => call.includes("issue close") && call.includes(ISSUE_URL)).length, 1, `${name}: the escalation closes`);
  }

  const reframed = host(t, [daemonRow(ago(25 * HOUR))], { reframed: true });
  assert.doesNotMatch((await reframed.approve(ASKS[0]!)).said, /no daemon reads/, "a reframed ask is a proposal, which files a pull request from any host");
});
