/**
 * W1-T17962, W1-T18857: a GitHub that knows only what the harness pushed and sent, for the tests of the hosted pre-open gate. A
 * run exists once its event was sent, and its artifact is a real zip.
 */
import assert from "node:assert/strict";

import { CENSUS_COUNTS_STEP_JOB } from "#src/lib/ci-parity.js";
import { HOSTED_GATE_JOB, HOSTED_GATE_REF_PREFIX, HOSTED_GATE_WORKFLOW, hostedSuitesArtifact, type HostedGatePorts, type HostedGateRun } from "#src/lib/preopen-gate-hosted.js";
import type { GateRun } from "#src/lib/preopen-gate.js";

export const NOW = 1_700_000_000_000;
export const HEAD = "a".repeat(40);
export const OTHER_HEAD = "b".repeat(40);
export const KEY = { tree: "c".repeat(40), head: HEAD, base: "d".repeat(40), recipe: "recipe" };
export const TARGET = { owner: "acme", repo: "core", branch: "run-W1-T1-1700000000000" };
export const at = (seconds: number) => new Date(NOW + seconds * 1000).toISOString();

/** A zip whose members are stored, not compressed: the shape GitHub serves an artifact in, without its compression. */
export function storedZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), data);
    centrals.push(central, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A light gate's step log: a plan, one phase, one fast job and the census counts, the named ones failing. */
export const stepRecords = (failed: string[] = []) => [
  { plan: { phases: ["default", "fast"], fast_jobs: ["rule-checks"] } },
  { phase: "default", ok: true, ms: 1 },
  { job: "rule-checks", ok: !failed.includes("rule-checks"), ms: 2 },
  { job: CENSUS_COUNTS_STEP_JOB, ok: true, ms: 3 },
];

export interface Files { receipt: Record<string, unknown>; summary: Record<string, unknown>; steps: unknown[] }

export const passed = (gateId: string): Files => ({
  receipt: { gate_id: gateId, head_sha: HEAD, exit_code: 0 },
  summary: { ok: true, headSha: HEAD, finishedAt: at(200), durationMs: 90_000, steps: [{ name: "rule-checks", ok: true }] },
  steps: stepRecords(),
});
export const failedAt = (gateId: string): Files => ({
  receipt: { gate_id: gateId, head_sha: HEAD, exit_code: 1 },
  summary: { ok: false, headSha: HEAD, finishedAt: at(200), durationMs: 90_000, steps: [{ name: "rule-checks", ok: false, detail: "refused" }] },
  steps: stepRecords(["rule-checks"]),
});
export const zipOf = ({ receipt, summary, steps }: Files) =>
  storedZip({ "receipt.json": JSON.stringify(receipt), "summary.json": JSON.stringify(summary), "steps.ndjson": steps.map((row) => JSON.stringify(row)).join("\n") });

export interface World {
  ports?: Partial<HostedGatePorts>;
  zip?: (gateId: string) => Buffer;
  run?: Record<string, unknown>;
  artifact?: Record<string, unknown>;
  /** The light gate's job, and the suite jobs that GitHub lists around it. */
  job?: Record<string, unknown>;
  suiteJobs?: Array<Record<string, unknown>>;
  /** The artifact zip of each suite part, and what GitHub says of it. A part has a job that ended after 300 s unless `suiteJobs` is given. */
  suites?: Record<string, (gateId: string) => Buffer | Promise<Buffer>>;
  suiteArtifact?: Record<string, unknown>;
  /** Refs another builder left on origin. */
  leftRefs?: string[];
}

/** The job of one suite part, ended 300 s after the run was created. */
export const suiteJob = (part: string, fields: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ name: `preopen-suites-hosted (${part})`, status: "completed", started_at: at(20), completed_at: at(300), ...fields });

/** GitHub as the harness sees it: refs appear when pushed, and a run exists once its event was sent. */
export function hostedWorld(world: World = {}) {
  const parts = Object.keys(world.suites ?? {});
  const events: string[] = [];
  const refs = new Set(world.leftRefs ?? []);
  let gateId = "";
  const ports: HostedGatePorts = {
    findSecret: async () => undefined,
    async push(refspecs) {
      for (const spec of refspecs) {
        const [source, ref] = spec.split(":") as [string, string];
        events.push(source === "" ? `delete ${ref}` : `push ${source}`);
        if (source === "") refs.delete(ref);
        else {
          refs.add(ref);
          gateId = ref.slice(HOSTED_GATE_REF_PREFIX.length);
        }
      }
    },
    listRefs: async () => [...refs],
    async sendEvent(payload) {
      events.push(`event ${payload.head_sha} ${payload.head_branch}`);
      assert.deepEqual(Object.keys(payload).sort(), ["gate_id", "head_branch", "head_sha"], "the event tells GitHub these three things and no more");
      assert.equal(payload.gate_id, gateId, "the event names the ref that was pushed");
    },
    async readJson(args) {
      const path = args[1]!;
      events.push(`read ${path.split("/actions/")[1]!.split("?")[0]}`);
      if (path.includes(`/workflows/${HOSTED_GATE_WORKFLOW}/runs`)) {
        return { workflow_runs: [
          { id: 1, display_title: "preopen-gate another", status: "completed" },
          { id: 7, display_title: `preopen-gate ${gateId}`, status: "completed", conclusion: "success", created_at: at(0), ...world.run },
        ] };
      }
      if (path.includes("/runs/7/jobs")) {
        const status = world.run?.status ?? "completed";
        const [first, ...others] = world.suiteJobs ?? parts.map((part) => suiteJob(part));
        return { jobs: [...(first ? [first] : []), { name: HOSTED_GATE_JOB, status, started_at: at(12), completed_at: status === "completed" ? at(132) : null, ...world.job }, ...others] };
      }
      assert.match(path, /\/runs\/7\/artifacts/);
      return { artifacts: [{ id: 9, name: `preopen-gate-${gateId}`, size_in_bytes: 900, expired: false, ...world.artifact },
        ...parts.map((part, i) => ({ id: 21 + i, name: hostedSuitesArtifact(gateId, part), size_in_bytes: 900, expired: false, ...world.suiteArtifact }))] };
    },
    async readZip(args) {
      const id = Number(/\/actions\/artifacts\/(\d+)\/zip$/.exec(args[1]!)?.[1]);
      if (id > 20) {
        events.push(`read suites ${parts[id - 21]}`);
        return world.suites![parts[id - 21]!]!(gateId);
      }
      assert.equal(id, 9);
      return (world.zip ?? ((id: string) => zipOf(passed(id))))(gateId);
    },
    ...world.ports,
  };
  return { events, refs, gateId: () => gateId, run: { ...TARGET, ...ports } satisfies HostedGateRun };
}

export const HOST_PASS: GateRun = { exitCode: 0, gateMode: "light", stepLog: stepRecords() };
export const HOST_FAIL: GateRun = { exitCode: 1, gateMode: "light", stepLog: stepRecords(["rule-checks"]), summary: { failedSteps: ["rule-checks"] } };
