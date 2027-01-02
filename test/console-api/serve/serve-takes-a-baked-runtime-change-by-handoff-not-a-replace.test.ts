/**
 * W1-T11143: serve's container was replaced 23 times in the week to 2026-10-27 for image drift on its baked runtime source
 * alone, each replace a console outage, while the supervisor's slot handoff already moves serving between generations. A
 * drift in BAKED_RUNTIME_SOURCE_PATHS and nothing else is now asked of the running supervisor as a handoff.
 */
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { GenerationMessage } from "#src/lib/serve-generation.js";
import {
  decideServePolicyConvergence, judgeServeSourceHandoff, realServePolicyDeps, runServePolicyCycle, SERVE_HANDOFF_ASK_FILE,
  SERVE_SOURCE_HANDOFF_DEADLINE_MS, SERVE_SOURCE_HANDOFF_FILE, type ServePolicyInputs,
} from "#src/lib/serve-policy-convergence.js";
import {
  createServeSupervisor, HANDOFF_ASK_FILE, SERVE_HANDOFF_SPACING_MAX_MS, STANDBY_READY_BOUND_MS, type GenerationProcess, type PreparedSlot,
  type ServeSupervisorOptions,
} from "#src/lib/serve-supervisor.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MIN = 60_000;
const NOW = Date.parse("2026-12-30T10:00:00Z");
const BUILD = "b".repeat(40);
const HEAD = "c".repeat(40);
const row = (ms: number, step: string, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ ts: new Date(ms).toISOString(), task_id: "SERVE", step, lane: "serve", ...extra })}\n`;

interface World {
  /** commits behind origin/main on baked runtime source, on every other baked input */
  source: number;
  other: number;
  /** what the supervisor does with an ask: answer it as accepted or refused, or never (a supervisor from before the ask) */
  supervisor: "accepts" | "refuses" | "silent";
  published: boolean;
  /** runs when the host asks git whether a finished handoff's tree holds the asked sha */
  onContains?: () => void;
}

/** What a rotation does to rows no step list keeps: they leave the live file and are only in the archive cut at `atMs`. */
function rotate(ledgerPath: string, atMs: number): void {
  const stamp = new Date(atMs).toISOString().replace(/[:.]/g, "-");
  renameSync(ledgerPath, join(ledgerPath, "..", `ledger.${stamp}.ndjson`));
  writeFileSync(ledgerPath, row(atMs, "fix.dispatch"));
}

function host(t: TestContext, world: World) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-source-handoff-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installPath = join(root, "install"), stateRoot = join(root, "primary-state");
  mkdirSync(join(installPath, ".remudero"), { recursive: true });
  mkdirSync(join(stateRoot, "state"), { recursive: true });
  writeFileSync(join(installPath, ".remudero", "daemon-instances.yaml"),
    `instances:\n  core:\n    primary: true\n    state_dir: ${stateRoot}\n    container_name: remudero-daemon\n`);
  const ledgerPath = join(stateRoot, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const clock = { now: NOW };
  const commands: string[] = [];
  const asked: string[] = [];
  const exec = (cmd: string, args: string[]): string => {
    commands.push([cmd, ...args].join(" "));
    const line = [cmd, ...args].join(" ");
    if (line.includes("cat /etc/rmd-build-sha")) return `${BUILD}\n`;
    if (cmd === "git" && args.includes("rev-list")) {
      const range = args[args.indexOf("--count") + 1]!;
      if (range.startsWith(HEAD)) return "0\n"; // everything up to the asked sha is carried by the handoff
      return `${args.includes("src/lib/serve-supervisor.ts") ? world.source : world.other}\n`;
    }
    if (cmd === "git" && args.includes("rev-parse")) return `${HEAD}\n`;
    if (cmd === "git" && args.includes("merge-base")) {
      world.onContains?.();
      return "";
    }
    if (cmd === "git" && args.includes("show")) return "{}";
    if (cmd === "docker" && args.some((arg) => arg.startsWith("rmd_ask_json="))) {
      const ask = JSON.parse(args.find((arg) => arg.startsWith("rmd_ask_json="))!.slice("rmd_ask_json=".length)) as { id: string };
      asked.push(ask.id);
      if (world.supervisor !== "silent") {
        appendFileSync(ledgerPath, row(clock.now + 1000, "serve.handoff_ask_acked", world.supervisor === "accepts"
          ? { ask_id: ask.id, accepted: true } : { ask_id: ask.id, accepted: false, reason: "handoff_off" }));
      }
      return "";
    }
    return "";
  };
  const seams = realServePolicyDeps({ installPath, stateRoot }, exec, undefined, undefined, (ms) => { clock.now += ms; });
  const rows: Array<{ step: string; reason?: string; delivered_by?: string }> = [];
  let replaced = 0;
  const tick = (atMs: number) => {
    clock.now = atMs;
    const deps = {
      ...seams,
      log: (step: string, extra: { reason?: string; delivered_by?: string } = {}) => void rows.push({ step, reason: extra.reason, delivered_by: extra.delivered_by }),
      now: () => atMs,
      stopPresent: () => false,
      pausePresent: () => false,
      serveHandoffInProgress: () => false,
      serveHealthy: () => true,
      servePolicyLastFailedAtMs: () => undefined,
      servePolicyDrift: () => [],
      serveMountPlanDrift: () => [],
      newestBakedSha: () => HEAD,
      imagePublished: () => world.published,
      // the replaced container runs the newest image, so nothing is behind it
      replaceServe: () => { replaced += 1; world.source = 0; world.other = 0; },
      clearServePolicyFailure: () => {},
    } as unknown as Parameters<typeof runServePolicyCycle>[0];
    const before = rows.length;
    const out = runServePolicyCycle(deps, { imageDriftOnly: true });
    return { out, rows: rows.slice(before) };
  };
  return { tick, ledgerPath, stateRoot, commands, asked, replaced: () => replaced, record: () => join(stateRoot, "state", `${SERVE_SOURCE_HANDOFF_FILE}.json`) };
}

test("W1-T11143 criterion 1: baked source drift alone is asked of the supervisor as a handoff and never replaces the container", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  const first = h.tick(NOW);
  assert.equal(first.out.deliveredBy, "handoff", first.out.reason);
  assert.equal(first.out.replaced, false);
  assert.deepEqual(first.rows.map((r) => [r.step, r.delivered_by]), [["deploy.serve_policy_handoff", "handoff"]]);
  assert.equal(h.replaced(), 0, "no container was replaced");
  assert.equal(h.asked.length, 1);
  assert.ok(existsSync(h.record()), "the acknowledged ask is on record");
  // a minute later the handoff has not finished: the next tick waits, asks nothing more and replaces nothing
  const waiting = h.tick(NOW + MIN);
  assert.deepEqual(waiting.rows.map((r) => r.step), ["deploy.serve_policy_held"]);
  assert.match(waiting.rows[0]!.reason!, /handoff asked 1 min ago is not done/);
  assert.equal(h.asked.length, 1);
  // the supervisor finishes the handoff onto a tree holding the asked sha: the drift is carried, and the tick has nothing to do
  appendFileSync(h.ledgerPath, row(NOW + 5 * MIN, "serve.handoff_done", { fromSha: BUILD, toSha: HEAD }));
  const done = h.tick(NOW + 6 * MIN);
  assert.deepEqual(done.rows, []);
  assert.equal(h.replaced(), 0);
  assert.equal(h.asked.length, 1);
});

test("W1-T11143 criterion 1: a handoff that finished is read from the archive, and stays finished once its row is older than the read", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  appendFileSync(h.ledgerPath, row(NOW + 5 * MIN, "serve.handoff_done", { fromSha: BUILD, toSha: HEAD }));
  rotate(h.ledgerPath, NOW + 6 * MIN);
  assert.doesNotMatch(readFileSync(h.ledgerPath, "utf8"), /serve\.handoff/, "control: the live file holds no handoff row");
  assert.deepEqual(h.tick(NOW + 7 * MIN).rows, [], "the archived row says the handoff is done");
  assert.equal((JSON.parse(readFileSync(h.record(), "utf8")) as { done?: boolean }).done, true, "and the record keeps it");
  // a day on, the newest rotation is further from that archive than the deadline, so the row is no longer read
  rotate(h.ledgerPath, NOW + 24 * 60 * MIN);
  assert.deepEqual(h.tick(NOW + 24 * 60 * MIN + MIN).rows, []);
  assert.equal(h.replaced(), 0, "a finished handoff is never followed by a replace for the same drift");
  assert.equal(h.asked.length, 1);
});

test("W1-T11143 criterion 1: a finished handoff whose record cannot be written is still finished", (t) => {
  const world: World = { source: 3, other: 0, supervisor: "accepts", published: true };
  const h = host(t, world);
  h.tick(NOW);
  appendFileSync(h.ledgerPath, row(NOW + 5 * MIN, "serve.handoff_done", { fromSha: BUILD, toSha: HEAD }));
  // a directory in the record's place refuses the rename that would write it
  world.onContains = () => { rmSync(h.record(), { recursive: true, force: true }); mkdirSync(h.record()); };
  assert.deepEqual(h.tick(NOW + 6 * MIN).rows, []);
  assert.equal(h.replaced(), 0);
  assert.throws(() => readFileSync(h.record(), "utf8"), /EISDIR/, "control: the record was not written");
});

test("W1-T11143 criterion 2: an unreadable handoff ledger waits only until the deadline, then replaces", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  appendFileSync(h.ledgerPath, "not json\n");
  const waiting = h.tick(NOW + MIN);
  assert.equal(h.replaced(), 0, "an unreadable row cannot prove the handoff failed early");
  assert.match(waiting.out.reason, /handoff asked .* min ago is not done/);
  const expired = h.tick(NOW + SERVE_SOURCE_HANDOFF_DEADLINE_MS + MIN);
  assert.equal(expired.out.deliveredBy, "replace", expired.out.reason);
  assert.equal(h.replaced(), 1, "the unreadable ledger leaves the deadline as the fallback");
});

test("W1-T11143 criterion 2: a handoff row cut off mid-write proves no end, so the deadline decides", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  // the row names a step this read keeps, and its JSON is not whole
  appendFileSync(h.ledgerPath, `${row(NOW + MIN, "serve.handoff_done", { fromSha: BUILD, toSha: HEAD }).trimEnd().slice(0, -1)}\n`);
  const waiting = h.tick(NOW + 2 * MIN);
  assert.equal(h.replaced(), 0, "a cut row is neither a finished handoff nor a failed one");
  assert.match(waiting.out.reason, /handoff asked .* min ago is not done/);
  const expired = h.tick(NOW + SERVE_SOURCE_HANDOFF_DEADLINE_MS + MIN);
  assert.equal(expired.out.deliveredBy, "replace", expired.out.reason);
  assert.equal(h.replaced(), 1);
});

test("W1-T11143 criterion 2: a failed ancestor check leaves completion unproven until replace", (t) => {
  const world: World = { source: 3, other: 0, supervisor: "accepts", published: true, onContains: () => { throw new Error("git unavailable"); } };
  const h = host(t, world);
  h.tick(NOW);
  appendFileSync(h.ledgerPath, row(NOW + MIN, "serve.handoff_done", { fromSha: BUILD, toSha: HEAD }));
  const waiting = h.tick(NOW + 2 * MIN);
  assert.equal(h.replaced(), 0, "a failed ancestor check cannot certify handoff completion");
  assert.match(waiting.out.reason, /handoff asked .* min ago is not done/);
  const expired = h.tick(NOW + SERVE_SOURCE_HANDOFF_DEADLINE_MS + MIN);
  assert.equal(expired.out.deliveredBy, "replace", expired.out.reason);
  assert.equal(h.replaced(), 1, "an unproven handoff falls back to replace at its deadline");
});

test("W1-T11143 criterion 1: the first tick takes the handoff before any image is published, which a replace would wait for", (t) => {
  const h = host(t, { source: 1, other: 0, supervisor: "accepts", published: false });
  const out = h.tick(NOW);
  assert.equal(out.out.deliveredBy, "handoff", out.out.reason);
  assert.equal(h.replaced(), 0);
});

test("W1-T11143 criterion 1: the supervisor answers a file ask with an acknowledgement row and requests the handoff", async () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-source-handoff-sup-`));
  try {
    const { supervisor, logs, state, slotsPrepared } = supervisorWithAsks({ file: join(dir, HANDOFF_ASK_FILE) });
    await supervisor.start();
    writeFileSync(join(dir, HANDOFF_ASK_FILE), JSON.stringify({ id: "ask-1", targetSha: HEAD }));
    state.tick();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    const acked = logs.find((l) => l.step === "serve.handoff_ask_acked");
    assert.deepEqual([acked?.extra?.ask_id, acked?.extra?.accepted], ["ask-1", true]);
    assert.equal(existsSync(join(dir, HANDOFF_ASK_FILE)), false, "the ask is consumed");
    assert.equal(slotsPrepared(), 1, "the handoff ran: its next generation was prepared");
    assert.equal(supervisor.activeSha(), "sha-2", "and serves the newer tree");
    assert.ok(logs.some((l) => l.step === "serve.handoff_done"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T11143 criterion 2: any drift beside baked source keeps the container replace", (t) => {
  const h = host(t, { source: 3, other: 1, supervisor: "accepts", published: true });
  const out = h.tick(NOW);
  assert.equal(out.out.deliveredBy, "replace", out.out.reason);
  assert.equal(h.replaced(), 1);
  assert.equal(h.asked.length, 0, "no handoff was asked for");
  assert.deepEqual(out.rows.map((r) => [r.step, r.delivered_by]), [["deploy.serve_policy_replace", "replace"], ["deploy.serve_policy_replaced", "replace"]]);
});

test("W1-T11143 criterion 2: resource drift beside source-only image drift keeps the container replace", () => {
  const input: ServePolicyInputs = {
    drift: [{ field: "Memory", expected: 2, actual: 1 }], imageDrift: { expected: HEAD, actual: BUILD, sourceOnly: true }, stopPresent: false,
    pausePresent: false, handoffInProgress: false, healthy: true, lastFailedAtMs: undefined, sourceHandoff: { mode: "ask" }, nowMs: NOW,
  };
  assert.equal(decideServePolicyConvergence(input).deliveredBy, "replace");
  assert.equal(decideServePolicyConvergence({ ...input, drift: [] }).deliveredBy, "handoff");
});

test("W1-T11143 criterion 2: a supervisor too old to acknowledge the ask keeps the container replace, and withdraws the ask", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "silent", published: true });
  const out = h.tick(NOW);
  assert.equal(h.asked.length, 1);
  assert.equal(h.replaced(), 1, out.out.reason);
  assert.equal(out.out.deliveredBy, "replace");
  assert.match(out.out.reason, /did not take the handoff \(no answer within 15 s/);
  assert.deepEqual(out.rows.map((r) => r.step), ["deploy.serve_policy_handoff", "deploy.serve_policy_replace", "deploy.serve_policy_replaced"]);
  assert.ok(h.commands.some((c) => /^docker exec -e rmd_ask_file=handoff\.ask remudero-serve sh -c .*RMD_SERVE_GENS_DIR.*rm -f /.test(c)), "an ask no supervisor read is removed");
  assert.equal(existsSync(h.record()), false, "an unanswered ask leaves no record");
});

test("W1-T11143 criterion 2: an unanswered ask waits for the image a replace needs", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "silent", published: false });
  const out = h.tick(NOW);
  assert.equal(h.replaced(), 0);
  assert.deepEqual(out.rows.map((r) => r.step), ["deploy.serve_policy_handoff", "deploy.serve_policy_held"]);
  assert.match(out.rows[1]!.reason!, /not published yet — waiting for the build/);
});

test("W1-T11143 criterion 2: the handoff kill switch keeps the container replace", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "refuses", published: true });
  const out = h.tick(NOW);
  assert.equal(h.replaced(), 1, out.out.reason);
  assert.match(out.out.reason, /the supervisor refused it: handoff_off/);
});

test("W1-T11143 criterion 2: the supervisor does not accept an ask while the handoff kill switch is on", async () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-source-handoff-off-`));
  try {
    const { supervisor, logs, state, slotsPrepared } = supervisorWithAsks({ file: join(dir, HANDOFF_ASK_FILE) }, { handoffEnabled: () => false });
    await supervisor.start();
    writeFileSync(join(dir, HANDOFF_ASK_FILE), JSON.stringify({ id: "ask-2", targetSha: HEAD }));
    state.tick();
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
    const acked = logs.find((l) => l.step === "serve.handoff_ask_acked");
    assert.deepEqual([acked?.extra?.ask_id, acked?.extra?.accepted, acked?.extra?.reason], ["ask-2", false, "handoff_off"]);
    assert.equal(slotsPrepared(), 0, "no handoff ran, so the kill switch's exit never fired");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T11143 criterion 2: a file that is no ask, or cannot be read, is answered as refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-source-handoff-bad-`));
  try {
    const bad = supervisorWithAsks({ file: join(dir, HANDOFF_ASK_FILE) });
    await bad.supervisor.start();
    writeFileSync(join(dir, HANDOFF_ASK_FILE), "not json");
    bad.state.tick();
    assert.equal(bad.logs.find((l) => l.step === "serve.handoff_ask_acked")?.extra?.accepted, false);
    assert.match(String(bad.logs.find((l) => l.step === "serve.handoff_ask_acked")?.extra?.reason), /names no id/);
    const unreadable = supervisorWithAsks({ file: "/ask", read: () => { throw new Error("EACCES"); } });
    await unreadable.supervisor.start();
    unreadable.state.tick();
    assert.match(String(unreadable.logs.find((l) => l.step === "serve.handoff_ask_acked")?.extra?.reason), /could not be read: EACCES/);
    const none = supervisorWithAsks({ file: join(dir, "absent") });
    await none.supervisor.start();
    none.state.tick();
    assert.equal(none.logs.some((l) => l.step === "serve.handoff_ask_acked"), false, "no file, no answer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T11143 criterion 2: a handoff that aborts keeps the container replace", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  appendFileSync(h.ledgerPath, row(NOW + 3 * MIN, "serve.handoff_aborted", { criterion: "ready_bound", fromSha: BUILD }));
  const out = h.tick(NOW + 4 * MIN);
  assert.equal(h.replaced(), 1, out.out.reason);
  assert.equal(out.out.deliveredBy, "replace");
  assert.match(out.out.reason, /the earlier handoff failed \(the handoff ended in serve\.handoff_aborted \(ready_bound\)\)/);
});

test("W1-T11143 criterion 2: a handoff whose abort was rotated out of the live ledger keeps the container replace", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  appendFileSync(h.ledgerPath, row(NOW + 3 * MIN, "serve.handoff_aborted", { criterion: "ready_bound", fromSha: BUILD }));
  rotate(h.ledgerPath, NOW + 4 * MIN);
  const out = h.tick(NOW + 5 * MIN);
  assert.equal(h.replaced(), 1, out.out.reason);
  assert.match(out.out.reason, /the handoff ended in serve\.handoff_aborted \(ready_bound\)/);
});

test("W1-T11143 criterion 2: a handoff still deferred past the supervisor's own longest spacing keeps the container replace", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  appendFileSync(h.ledgerPath, row(NOW + MIN, "serve.handoff_deferred", { reason: "spacing" }));
  const inside = h.tick(NOW + SERVE_SOURCE_HANDOFF_DEADLINE_MS - MIN);
  assert.equal(h.replaced(), 0, "inside the deadline the host keeps waiting");
  assert.equal(inside.out.deliveredBy, undefined);
  const past = h.tick(NOW + SERVE_SOURCE_HANDOFF_DEADLINE_MS + MIN);
  assert.equal(h.replaced(), 1, past.out.reason);
  assert.match(past.out.reason, /not done .* min after its ask, past the supervisor's own spacing/);
});

test("W1-T11143 criterion 2: a replaced image's newer build sha is not held by an old ask, and the deadline is the supervisor's own spacing", () => {
  const record = { id: "x", buildSha: BUILD, sha: HEAD, askedAtMs: NOW };
  assert.deepEqual(judgeServeSourceHandoff(record, "d".repeat(40), [], NOW + MIN, () => true), { kind: "none" });
  assert.deepEqual(judgeServeSourceHandoff(undefined, BUILD, [], NOW, () => true), { kind: "none" });
  // a handoff onto a tree that does not hold the asked sha does not finish the ask
  const done = { ts: NOW + MIN, step: "serve.handoff_done", toSha: "e".repeat(40) };
  assert.equal(judgeServeSourceHandoff(record, BUILD, [done], NOW + 2 * MIN, () => false).kind, "pending");
  assert.equal(judgeServeSourceHandoff(record, BUILD, [done], NOW + 2 * MIN, () => true).kind, "done");
  assert.equal(judgeServeSourceHandoff(record, BUILD, [{ ts: NOW + MIN, step: "serve.handoff_skipped", reason: "already_serving", sha: HEAD }], NOW + 2 * MIN, () => true).kind, "done");
  assert.equal(judgeServeSourceHandoff(record, BUILD, [{ ts: NOW + MIN, step: "serve.handoff_skipped", reason: "failed_before", sha: HEAD }], NOW + 2 * MIN, () => true).kind, "failed");
  assert.equal(judgeServeSourceHandoff(record, BUILD, undefined, NOW + SERVE_SOURCE_HANDOFF_DEADLINE_MS + 1, () => true).kind, "failed", "an unread ledger leaves the deadline");
  assert.equal(SERVE_SOURCE_HANDOFF_DEADLINE_MS, SERVE_HANDOFF_SPACING_MAX_MS + STANDBY_READY_BOUND_MS);
  assert.equal(SERVE_HANDOFF_ASK_FILE, HANDOFF_ASK_FILE, "the host writes the file the supervisor reads");
});

test("W1-T11143 criterion 2: the ask is a file placed whole in the supervisor's generations directory", (t) => {
  const h = host(t, { source: 3, other: 0, supervisor: "accepts", published: true });
  h.tick(NOW);
  const place = h.commands.find((c) => c.includes("rmd_ask_json="))!;
  assert.match(place, /^docker exec -e rmd_ask_file=handoff\.ask -e rmd_ask_json=\{"id":"\d+-ccccccccc","targetSha":"c{40}"\} remudero-serve sh -c .*RMD_SERVE_GENS_DIR.*mv "\$f\.tmp" "\$f"$/);
  assert.equal((JSON.parse(readFileSync(h.record(), "utf8")) as { buildSha: string }).buildSha, BUILD);
});

/** A supervisor on a clock of its own that reads asks from `handoffAsks`; its generations promote and drain at once. */
function supervisorWithAsks(handoffAsks: NonNullable<ServeSupervisorOptions["handoffAsks"]>, extra: Partial<ServeSupervisorOptions> = {}) {
  const slots = new Map<string, PreparedSlot>();
  let forks = 0;
  let prepared = 0;
  const spawn: ServeSupervisorOptions["spawn"] = (command, env) => {
    slots.set(env.RMD_SERVE_READY_SOCKET, JSON.parse(command.args[0]) as PreparedSlot);
    forks += 1;
    const onMessage: Array<(m: GenerationMessage) => void> = [];
    const onExit: Array<(c: number | null, s: string | null) => void> = [];
    const generation: GenerationProcess = {
      pid: forks,
      send(message) {
        if (message.type === "rmd.promote") queueMicrotask(() => onMessage.forEach((l) => l({ type: "rmd.promoted" })));
        if (message.type === "rmd.shed_workers") queueMicrotask(() => onMessage.forEach((l) => l({ type: "rmd.shed_workers_done", workers: 0 })));
        if (message.type === "rmd.drain") queueMicrotask(() => onExit.forEach((l) => l(0, null)));
      },
      onMessage: (l) => void onMessage.push(l),
      onExit: (l) => void onExit.push(l),
      kill: () => onExit.forEach((l) => l(null, "SIGKILL")),
    };
    return generation;
  };
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const ticks: Array<() => void> = [];
  const supervisor = createServeSupervisor({
    coldSlot: { dir: "/cold", sha: "sha-1" },
    prepare: async (activeDir) => ({ dir: activeDir === "/slot-a" ? "/slot-b" : "/slot-a", sha: `sha-${++prepared + 1}` }),
    spawn,
    get: async (socketPath, path) => path === "/v1/version"
      ? { status: 200, body: JSON.stringify({ sha: slots.get(socketPath)?.sha }) }
      : { status: 200, body: JSON.stringify({ ready: true, criteria: [] }) },
    command: (slot) => ({ exec: "gen", execArgv: [], args: [JSON.stringify(slot)], cwd: slot.dir }),
    log: (step, fields) => void logs.push({ step, extra: fields }),
    exit: () => {},
    sleep: () => new Promise<void>((resolve) => setTimeout(resolve, 1)),
    every: (tick) => { ticks.push(tick); return () => {}; },
    freeMemory: () => undefined, rss: () => undefined, peakRss: () => 1_000,
    hostPressure: async () => ({ atMs: Date.now(), memAvailableBytes: 2 ** 40, swapInPagesPerSec: 0, psiSomeAvg10: 0, psiFullAvg10: 0, unread: [] }),
    upgradeThresholds: () => ({ hostReserveBytes: 0, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, staleMs: 600_000 }),
    socketPathFor: (n) => `/sock/${n}`,
    handoffAsks,
    ...extra,
  });
  // the supervisor's own timers are the only ones registered through `every` here, so the last one is the ask poll
  return { supervisor, logs, state: { tick: () => ticks.at(-1)!() }, slotsPrepared: () => prepared };
}
