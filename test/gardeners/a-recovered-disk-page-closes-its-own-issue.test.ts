import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { NEEDS_HUMAN_LABEL, type OpenIssue } from "#src/lib/escalate.js";
import { hostPageIssues, hostResourceStatePath, runHostResourcePass, runHostResourcePassAsync, type HostResourcePorts } from "#src/lib/host-resource-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const START = Date.parse("2026-12-24T00:00:00Z");
const HOUR = 3_600_000;
const GIB = 1024 ** 2;
const RESERVE_PAGE = "host-reserve-azure-state";
const CLEANUP_PAGE = "host-disk-cleanup-azure";

const issue = (number: number, taskId: string): OpenIssue =>
  ({ number, url: `https://github.com/o/r/issues/${number}`, title: `[BLOCKED] ${taskId}`, body: `**Class:** BLOCKED\n**Task:** ${taskId}\n` });

/** One host with a 20 GiB reserve on its data disk, so a page opens below 30 GiB free, and the issues open on GitHub. */
function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "disk-page-recovery");
  const open: OpenIssue[] = [];
  const closes: Array<{ url: string; comment: string }> = [];
  const rows: Array<Record<string, unknown>> = [];
  let now = START, opened = 0, reads = 0;
  const gateway = {
    listOpen: async (label: string): Promise<OpenIssue[]> => { assert.equal(label, NEEDS_HUMAN_LABEL); reads++; return [...open]; },
    closeWithComment: async (url: string, comment: string): Promise<void> => {
      closes.push({ url, comment });
      open.splice(open.findIndex((i) => i.url === url), 1);
    },
  };
  const ports = (over: Partial<HostResourcePorts>, payload: string): HostResourcePorts => ({
    stateDir: dir, clock: fixedClock(now), planOrigins: () => [],
    readHeartbeats: () => [{ host: "azure", payload }],
    log: (step, extra) => void rows.push({ step, ...extra }),
    // The falling trend raises its own page; only the disk's reserve and cleanup pages are under test.
    escalate: (e) => {
      if (e.taskId !== RESERVE_PAGE && e.taskId !== CLEANUP_PAGE) return "";
      open.push(issue(++opened, e.taskId));
      return open.at(-1)!.url;
    },
    ...hostPageIssues(gateway),
    ...over,
  });
  const beat = (free: number | string, cleanup?: string): string => {
    now += HOUR;
    return Object.entries({
      beat_ts: fixedClock(now).iso(), state_fs_device: "/dev/data", state_fs_reserve_kb: 20 * GIB,
      state_fs_free_kb: typeof free === "number" ? free * GIB : free, ...(cleanup ? { disk_relief_verdict: cleanup } : {}),
    }).map(([k, v]) => `${k}=${v}`).join("\n");
  };
  return {
    dir, open, closes, rows, ports, beat,
    reads: () => reads,
    pass: async (free: number | string, cleanup?: string, over: Partial<HostResourcePorts> = {}) => {
      const payload = beat(free, cleanup);
      await runHostResourcePassAsync(ports(over, payload));
    },
    episodes: (): string[] => Object.keys(JSON.parse(readFileSync(hostResourceStatePath(dir), "utf8")).episodes).filter((k) => /:(reserve|cleanup)$/.test(k)),
    of: (step: string) => rows.filter((r) => r.step === `host_resource.${step}`),
  };
}

test("W1-T18605: a low-disk page closes when the space is back", async (t) => {
  const f = fixture(t);
  await f.pass(25);
  await f.pass(18);
  assert.equal(f.open.length, 2, "a deeper fall opens a second page");
  await f.pass("unknown");
  await f.pass(29.9);
  assert.equal(f.closes.length, 0, "an unread disk or one still short closes nothing");
  await f.pass(30);
  assert.deepEqual(f.closes.map((c) => c.url), ["https://github.com/o/r/issues/1", "https://github.com/o/r/issues/2"]);
  assert.match(f.closes[0]!.comment, /Free disk on azure state is 30\.0 GiB again, above the 30\.0 GiB/);
  assert.deepEqual(f.of("recovered").map((r) => [r.key, r.issue_urls]), [["azure:state:reserve", f.closes.map((c) => c.url)]]);
  assert.deepEqual(f.episodes(), []);
  await f.pass(25);
  assert.equal(f.open.length, 1, "a later fall pages again");
  await f.pass(38);
  assert.equal(f.closes.length, 3, "and that page closes within the same day");
});

test("W1-T18605: a low-disk page that no record remembers closes too", async (t) => {
  const f = fixture(t);
  f.open.push(issue(6974, RESERVE_PAGE), issue(7001, "host-reserve-azure-root"), issue(7002, "host-reserve-mini-state"), issue(7003, "W1-T1"), { number: 7004, url: "https://github.com/o/r/issues/7004" });
  await f.pass(38);
  assert.deepEqual(f.closes.map((c) => c.url), ["https://github.com/o/r/issues/6974"], "only the page of the measured disk closes");
  assert.deepEqual(f.of("recovered").map((r) => r.issue_urls), [["https://github.com/o/r/issues/6974"]]);

  // The page of a later fall loses its record with the state file.
  await f.pass(25);
  rmSync(hostResourceStatePath(f.dir));
  await f.pass(38);
  assert.equal(f.closes.length, 2);
});

test("W1-T18605: a healthy disk reads the open issues once a day", async (t) => {
  const f = fixture(t);
  for (let hour = 0; hour < 24; hour++) await f.pass(38);
  assert.equal(f.reads(), 1);
  f.open.push(issue(6974, RESERVE_PAGE));
  await f.pass(38);
  assert.equal(f.reads(), 2);
  assert.equal(f.closes.length, 1, "a page found on a later day closes");
});

test("W1-T18605: a page that could not be closed is tried again on the next pass", async (t) => {
  const refused = async (): Promise<never> => { throw new Error("GitHub said no"); };
  for (const [name, over] of [
    ["failed read", { listOpenPages: refused }], ["failed close", { closeIssue: refused }],
    ["no list", { listOpenPages: hostPageIssues({}).listOpenPages }], ["no close", { closeIssue: hostPageIssues({}).closeIssue }],
  ] as const) {
    await t.test(name, async (t) => {
      const f = fixture(t);
      await f.pass(25);
      await f.pass(38, undefined, over);
      assert.deepEqual(f.of("failed").map((r) => [r.key, r.stage]), [["azure:state:reserve", "close_page"]]);
      assert.equal(f.of("recovered").length, 0);
      assert.deepEqual(f.episodes(), ["azure:state:reserve"], "the episode stays until its page is closed");
      await f.pass(38);
      assert.equal(f.closes.length, 1);
      assert.deepEqual(f.episodes(), []);
    });
  }
});

test("W1-T18605: a page about a failing disk cleanup closes when the cleanup works again", async (t) => {
  const f = fixture(t);
  await f.pass(38, "FAILED: compiled_builds failed in 2 passes in a row");
  await f.pass(38);
  assert.equal(f.closes.length, 0, "a beat without a verdict closes nothing");
  await f.pass(38, "ok");
  assert.match(f.closes[0]!.comment, /The disk cleanup on azure works again/);
  assert.deepEqual(f.episodes(), []);
  await f.pass(38, "STALE: no pass");
  await f.pass(38, "ok");
  assert.equal(f.closes.length, 2);
});

test("W1-T18605: a pass that cannot close issues leaves the page to the next one that can", async (t) => {
  const f = fixture(t);
  await f.pass(25);
  runHostResourcePass(f.ports({}, f.beat(38)));
  assert.equal(f.closes.length, 0);
  assert.deepEqual(f.episodes(), []);
  await f.pass(38);
  assert.equal(f.closes.length, 1);
});

test("W1-T18605: a state file from before this change still reads", async (t) => {
  const f = fixture(t);
  writeFileSync(hostResourceStatePath(f.dir), JSON.stringify({ episodes: { "azure:state:reserve": { tier: "escalate", escalatedAt: "2026-12-23T23:28:52Z", pagedStep: 0 } } }));
  f.open.push(issue(6974, RESERVE_PAGE));
  await f.pass(38);
  assert.equal(f.closes.length, 1);
});
