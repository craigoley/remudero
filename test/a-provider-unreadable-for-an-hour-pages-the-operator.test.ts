/**
 * W1-T15495: an enabled worker provider whose capacity reads unreadable for an hour in a row pages the operator, once per
 * outage, with the reason class, the first unreadable time and the fix; the first readable reading ends it with one
 * `provider.readable_restored` row. The page only reports -- no routing file or decision changes.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import {
  PROVIDER_UNREADABLE_PAGE_MS,
  readProviderRoutingStatus,
  stepProviderReadability,
  watchProviderReadability,
  withProviderReadabilityWatch,
  writeProviderRoutingStatus,
  type ProviderReadabilityDue,
} from "#src/lib/provider-routing-status.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import type { WorkerProviderId } from "#src/lib/config.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-12-10T00:00:00Z");
const MIN = 60_000;

const daemonModule = await import(pathToFileURL(join(REPO_ROOT, "src", "cli", "commands", "daemon" + ".ts")).href) as {
  providerUnreadableEscalation: (due: ProviderReadabilityDue) => Escalation;
};

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}provider-readability-`));
  mkdirSync(join(dir, "state"), { recursive: true });
  return dir;
}

const readableCapacity = (provider: WorkerProviderId): ProviderCapacity =>
  ({ provider, readable: true, windows: [{ name: "5h", usedPercent: 10 }] });
const unreadableCapacity = (provider: WorkerProviderId, detail = "capacity read failed"): ProviderCapacity =>
  ({ provider, readable: false, windows: [], detail });

/** The daemon's own write: a blocked routing status carrying both providers' capacity at `atMs`. */
function publish(dir: string, atMs: number, capacities: ProviderCapacity[], enabled: WorkerProviderId[] = ["claude", "codex"]): void {
  writeProviderRoutingStatus(dir, { state: "blocked", capacities, enabledProviders: enabled, reservePercent: 10, observedAtMs: atMs, cacheValidMs: 60_000 });
}

function harness(dir: string) {
  const raised: ProviderReadabilityDue[] = [];
  const rows: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const look = (atMs: number) => watchProviderReadability({
    root: dir, home: "/home/daemon",
    read: (r) => readProviderRoutingStatus(r, { now: () => atMs }),
    raise: (due) => { raised.push(due); },
    log: (step, fields) => rows.push({ step, fields }),
  });
  return { raised, rows, look };
}

test("W1-T15495 criterion 1: a provider unreadable for 60 minutes opens one escalation naming provider, reason, first time and fix", async () => {
  const dir = root();
  try {
    const { raised, look } = harness(dir);
    publish(dir, T0, [readableCapacity("claude"), unreadableCapacity("codex", "auth token expired")]);
    await look(T0);
    publish(dir, T0 + 59 * MIN, [readableCapacity("claude"), unreadableCapacity("codex", "auth token expired")]);
    await look(T0 + 59 * MIN);
    assert.equal(raised.length, 0, "59 minutes is under the bound");
    publish(dir, T0 + 60 * MIN, [readableCapacity("claude"), unreadableCapacity("codex", "auth token expired")]);
    await look(T0 + 60 * MIN);
    assert.equal(raised.length, 1);
    const due = raised[0]!;
    assert.equal(due.provider, "codex");
    assert.equal(due.reason, "authentication-unavailable");
    assert.equal(due.firstUnreadableAt, new Date(T0).toISOString());
    assert.equal(due.unreadableMs, PROVIDER_UNREADABLE_PAGE_MS);
    assert.match(due.fix, /Sign codex in again in the daemon's home \(\/home\/daemon\)/);
    // Later readings of the same outage open nothing more.
    publish(dir, T0 + 90 * MIN, [readableCapacity("claude"), unreadableCapacity("codex", "auth token expired")]);
    await look(T0 + 90 * MIN);
    assert.equal(raised.length, 1);

    const escalation = daemonModule.providerUnreadableEscalation(due);
    assert.equal(escalation.class, "MANUAL");
    assert.equal(escalation.taskId, `PROVIDER-UNREADABLE:codex:${new Date(T0).toISOString()}`);
    for (const part of ["codex", "authentication-unavailable", new Date(T0).toISOString(), due.fix]) {
      assert.ok(escalation.detail.includes(part), `detail names ${part}`);
    }
    assert.ok(escalation.options.length >= 1);
    assert.ok(escalation.options.some((option) => option.label === escalation.recommendation));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15495 criterion 1: a capacity reason names waiting or raising the reserve, and a failed raise retries on the next look", async () => {
  const dir = root();
  try {
    const raised: ProviderReadabilityDue[] = [];
    let failing = true;
    const rows: string[] = [];
    const look = (atMs: number) => watchProviderReadability({
      root: dir, read: (r) => readProviderRoutingStatus(r, { now: () => atMs }),
      raise: (due) => { if (failing) throw new Error("gh down"); raised.push(due); },
      log: (step) => rows.push(step),
    });
    publish(dir, T0, [unreadableCapacity("claude", "request timeout"), readableCapacity("codex")]);
    await look(T0);
    publish(dir, T0 + 61 * MIN, [unreadableCapacity("claude", "request timeout"), readableCapacity("codex")]);
    await look(T0 + 61 * MIN);
    assert.deepEqual(rows, ["provider.unreadable_escalation_failed"]);
    failing = false;
    await look(T0 + 62 * MIN);
    assert.equal(raised.length, 1);
    assert.equal(raised[0]!.reason, "capacity-unavailable");
    assert.match(raised[0]!.fix, /wait .*raise the reserve/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15495 criterion 2: a readable reading writes one restored row naming the span, and a later outage pages anew", async () => {
  const dir = root();
  try {
    const { raised, rows, look } = harness(dir);
    publish(dir, T0, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0);
    publish(dir, T0 + 75 * MIN, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0 + 75 * MIN);
    assert.equal(raised.length, 1);
    publish(dir, T0 + 80 * MIN, [readableCapacity("codex"), readableCapacity("claude")]);
    await look(T0 + 80 * MIN);
    await look(T0 + 80 * MIN);
    const restored = rows.filter((row) => row.step === "provider.readable_restored");
    assert.equal(restored.length, 1);
    assert.equal(restored[0]!.fields.provider, "codex");
    assert.equal(restored[0]!.fields.first_unreadable_at, new Date(T0).toISOString());
    assert.equal(restored[0]!.fields.restored_at, new Date(T0 + 80 * MIN).toISOString());
    assert.equal(restored[0]!.fields.outage_ms, 80 * MIN);

    // A second outage opens a second escalation under its own first-unreadable time.
    publish(dir, T0 + 100 * MIN, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0 + 100 * MIN);
    publish(dir, T0 + 161 * MIN, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0 + 161 * MIN);
    assert.equal(raised.length, 2);
    assert.equal(raised[1]!.firstUnreadableAt, new Date(T0 + 100 * MIN).toISOString());
    assert.notEqual(daemonModule.providerUnreadableEscalation(raised[0]!).taskId, daemonModule.providerUnreadableEscalation(raised[1]!).taskId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15495 criterion 2: under 60 minutes, or for a disabled provider, nothing is opened or restored", async () => {
  const dir = root();
  try {
    const { raised, rows, look } = harness(dir);
    // A blip that ends inside the hour writes nothing.
    publish(dir, T0, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0);
    publish(dir, T0 + 30 * MIN, [readableCapacity("codex"), readableCapacity("claude")]);
    await look(T0 + 30 * MIN);
    // A disabled provider unreadable for hours is not paged: only claude is enabled.
    publish(dir, T0 + 40 * MIN, [readableCapacity("claude"), unreadableCapacity("codex")], ["claude"]);
    await look(T0 + 40 * MIN);
    publish(dir, T0 + 400 * MIN, [readableCapacity("claude"), unreadableCapacity("codex")], ["claude"]);
    await look(T0 + 400 * MIN);
    assert.deepEqual(raised, []);
    assert.deepEqual(rows, []);
    // The outage file survives a restart: a fresh watch continues the same stretch.
    publish(dir, T0 + 500 * MIN, [readableCapacity("claude"), unreadableCapacity("codex")]);
    await look(T0 + 500 * MIN);
    const second = harness(dir);
    publish(dir, T0 + 561 * MIN, [readableCapacity("claude"), unreadableCapacity("codex")]);
    await second.look(T0 + 561 * MIN);
    assert.equal(second.raised.length, 1);
    assert.equal(second.raised[0]!.firstUnreadableAt, new Date(T0 + 500 * MIN).toISOString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15495 criterion 2: the daemon's read runs the watch at most once an interval and survives a watch fault", async () => {
  let nowMs = T0;
  let watched = 0;
  const faults: unknown[] = [];
  const wrapped = withProviderReadabilityWatch(async () => "fresh",
    async () => { watched += 1; if (watched === 2) throw new Error("state dir unwritable"); },
    { clock: clockFromMillisFn(() => nowMs), intervalMs: MIN, onFault: (error) => faults.push(error) });
  assert.equal(await wrapped(), "fresh");
  assert.equal(await wrapped(), "fresh");
  assert.equal(watched, 1, "a second read inside the interval does not look again");
  nowMs += MIN;
  assert.equal(await wrapped(), "fresh", "a throwing watch never fails the read it rides beside");
  assert.equal(watched, 2);
  assert.equal(faults.length, 1);
});

test("W1-T15495 criterion 2: a reading with no provider rows or no observation time leaves an open outage untouched", () => {
  const open = { codex: { firstUnreadableAt: new Date(T0).toISOString(), reason: "capacity-unreadable" as const, paged: true } };
  const noRows = [
    { version: 1, state: "unknown" as const, freshness: "unknown" as const, reason: "absent" as const },
    { version: 1, state: "not-probed" as const, freshness: "not-probed" as const, observedAt: new Date(T0 + 90 * MIN).toISOString(), providers: [] },
    { version: 1, state: "blocked" as const, freshness: "fresh" as const, providers: [{ provider: "codex" as const, readable: true, windows: [] }] },
  ];
  for (const status of noRows) {
    const stepped = stepProviderReadability(open, status);
    assert.deepEqual(stepped.outages, open, `${status.state} reading changes no outage`);
    assert.deepEqual(stepped.due, []);
    assert.deepEqual(stepped.restored, [], "an unobserved or row-less reading never counts as the provider reading again");
  }
});

test("W1-T15495 criterion 3: the page changes no routing file, policy or reading", async () => {
  const dir = root();
  try {
    const { raised, look } = harness(dir);
    publish(dir, T0, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0);
    publish(dir, T0 + 61 * MIN, [unreadableCapacity("codex"), readableCapacity("claude")]);
    const stateDir = join(dir, "state");
    const snapshot = () => Object.fromEntries(readdirSync(stateDir).filter((name) => name !== "provider-readability-watch.json")
      .map((name) => [name, readFileSync(join(stateDir, name), "utf8")]));
    const filesBefore = snapshot();
    const readingBefore = readProviderRoutingStatus(dir, { now: () => T0 + 61 * MIN });
    await look(T0 + 61 * MIN);
    assert.equal(raised.length, 1);
    assert.deepEqual(snapshot(), filesBefore, "every routing file is byte-identical after the page");
    assert.deepEqual(readProviderRoutingStatus(dir, { now: () => T0 + 61 * MIN }), readingBefore);
    assert.deepEqual(readdirSync(stateDir).sort(), [...Object.keys(filesBefore), "provider-readability-watch.json"].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15495 criterion 2: an unreadable or unwritable outage file is logged, never thrown, and pages nothing early", async () => {
  const dir = root();
  try {
    const { raised, rows, look } = harness(dir);
    // A directory where the outage file belongs: the read fails (EISDIR) and the write fails too.
    mkdirSync(join(dir, "state", "provider-readability-watch.json"));
    publish(dir, T0, [unreadableCapacity("codex"), readableCapacity("claude")]);
    await look(T0);
    assert.deepEqual(rows.map((row) => row.step), ["provider.readability_state_unreadable", "provider.readability_state_write_failed"]);
    assert.deepEqual(raised, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
