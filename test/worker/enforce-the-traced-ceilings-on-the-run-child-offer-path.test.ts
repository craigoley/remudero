// W1-T15145: the W1-T15143 trace found the whole-offer byte ceiling (OPS_CATALOG_MAX_OFFER_BYTES) enforced only by the
// helper that frames the offer; the run-child sender wrote whatever it was handed. spawnRunChild now judges the ceiling
// itself, before the spec names a pipe and before any byte reaches the child.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import type { ChildProcess } from "node:child_process";

import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { OPS_CATALOG_MAX_OFFER_BYTES } from "#src/lib/ops-catalog-source.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RUN_CHILD_OPS_BLOBS_UNSENT_STEP, spawnRunChild, type SpawnRunChildPorts } from "#src/lib/run-child.js";
import { readSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const OPS_TASK = "OPS-T2";
const SHA = "b".repeat(40);
const HASH = "a".repeat(64);
const GEN = { containerId: "c", initStart: "i" };
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => GEN };
const TASKS = [{ id: "W1-T1", title: "t", repo: "remudero", depends_on: [], type: "implement", verify: "auto", status: "queued" }];
type Row = Record<string, unknown> & { step: string };

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

/** spawnRunChild for the ops task with `offer` as what the parent keeps for it; the spawn options, rows, spec and fd 3 bytes. */
async function launchWith(label: string, offer: Buffer) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}offer-ceiling-${label}-`));
  scratch.push(root);
  const state = join(root, "state");
  mkdirSync(join(state, "engines", HASH), { recursive: true });
  writeFileSync(join(state, "engines", HASH, "engine.json"), JSON.stringify({ sha: SHA, sourceHash: HASH, builtAt: Date.now() }));
  writeFileSync(planDestinationPath(state), JSON.stringify({ repository: "acme-ops/ops-catalog", kinds: ["task"] }));
  const rows: Row[] = [];
  const reservation = {
    id: "reservation-1", workerClass: "implement", estimateMib: 1, estimateSource: "default", bindRoot: () => {}, releaseOccupancy: () => {},
  } as unknown as LearnedReservation;
  const ports: SpawnRunChildPorts = {
    mainSha: async () => SHA, engine: { isCurrent: () => true }, reserve: async () => reservation, probe, pollMs: 20, watch: false,
    opsOffer: (taskId) => (taskId === OPS_TASK ? offer : undefined),
  };
  const fd3 = new PassThrough();
  const received: Buffer[] = [];
  fd3.on("data", (chunk: Buffer) => { received.push(chunk); });
  const ended = new Promise<void>((resolve) => { fd3.on("end", resolve); });
  let spawnOptions: Parameters<NonNullable<SpawnRunChildPorts["spawn"]>>[2] | undefined;
  const launched = await spawnRunChild({
    taskId: OPS_TASK, stateRoot: state, repoDir: root, root, options: { skipGitSync: false },
    plan: async () => ({ plan: { tasks: TASKS } }), log: (step, extra) => { rows.push({ step, ...extra }); },
  }, {
    ...ports,
    spawn: (_command, _args, options) => {
      spawnOptions = options;
      return Object.assign(new EventEmitter(), { pid: 424_242, stdio: [null, null, null, options.offerPipe ? fd3 : null], unref() {} }) as unknown as ChildProcess;
    },
  });
  assert.ok(launched.started, JSON.stringify(launched));
  launched.settled.catch(() => {});
  launched.detach?.();
  const spec = readSpec(join(state, "runs", readdirSync(join(state, "runs"))[0]!));
  assert.ok(spec.ok, "the run spec is written");
  return { spawnOptions, rows, spec: spec.value, received, ended, fd3 };
}

test("W1-T15145 criterion 1: run-child refuses an offer above a traced ceiling before it writes any byte to the child, and names it", async () => {
  const oversize = Buffer.alloc(OPS_CATALOG_MAX_OFFER_BYTES + 1, 0x61);
  const { spawnOptions, rows, spec, received, fd3 } = await launchWith("over", oversize);
  assert.equal(spawnOptions?.offerPipe, undefined, "the child is started without the fd-3 pipe");
  assert.equal(spec.opsCatalogBlobsOffered, undefined, "the spec does not say an offer is coming");
  assert.equal(fd3.writableLength + received.length, 0, "no byte reached the child");
  const refusals = rows.filter((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP);
  assert.equal(refusals.length, 1, "the refusal is ledgered once");
  assert.equal(refusals[0]?.task_id, OPS_TASK);
  assert.match(String(refusals[0]?.reason), /OPS_CATALOG_MAX_OFFER_BYTES/, "the breached ceiling is named");
  assert.match(String(refusals[0]?.reason), new RegExp(String(oversize.length)), "and the size that breached it");
  assert.ok(rows.some((row) => row.step === "run_child.spawned"), "positive control: the child still starts, as it does with no offer");
});

test("W1-T15145 criterion 2: run-child offers a child task unchanged when every ceiling holds", async () => {
  const atCeiling = Buffer.alloc(OPS_CATALOG_MAX_OFFER_BYTES, 0x62);
  const { spawnOptions, rows, spec, received, ended } = await launchWith("within", atCeiling);
  await ended;
  assert.equal(spawnOptions?.offerPipe, true, "the child is spawned with the fd-3 pipe");
  assert.equal(spec.opsCatalogBlobsOffered, true, "the spec says an offer is coming");
  assert.ok(Buffer.concat(received).equals(atCeiling), "every byte of the offer reached the child, unchanged");
  assert.equal(rows.some((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP), false, "nothing is ledgered as unsent");
});
