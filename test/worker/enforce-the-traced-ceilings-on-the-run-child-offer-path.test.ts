// W1-T15145: the W1-T15143 trace found the whole-offer byte ceiling (OPS_CATALOG_MAX_OFFER_BYTES) enforced only by the
// helper that frames the offer; the run-child sender wrote whatever it was handed. spawnRunChild now judges the ceiling
// itself, before the spec names a pipe and before any byte reaches the child.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import type { ChildProcess } from "node:child_process";

import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { keptOpsCatalogBlobsForChild, OPS_CATALOG_MAX_OFFER_BYTES, readOpsCatalogSnapshotAsync } from "#src/lib/ops-catalog-source.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RUN_CHILD_OPS_BLOBS_UNSENT_STEP, spawnRunChild, type SpawnRunChildPorts } from "#src/lib/run-child.js";
import { readSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { removeGithubReadGap } from "#test/helpers/no-github-read-gap.js";

const OPS_TASK = "OPS-T2";
const OPS_REPOSITORY = "acme-ops/ops-catalog";
const OPS_REPOSITORY_ID = 91;
const SHA = "b".repeat(40);
const HASH = "a".repeat(64);
const GEN = { containerId: "c", initStart: "i" };
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => GEN };
const TASKS = [{ id: "W1-T1", title: "t", repo: "remudero", depends_on: [], type: "implement", verify: "auto", status: "queued" }];
type Row = Record<string, unknown> & { step: string };

const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

async function launchWith(label: string, opsOffer?: SpawnRunChildPorts["opsOffer"], taskId = OPS_TASK) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}offer-ceiling-${label}-`));
  scratch.push(root);
  const state = join(root, "state");
  mkdirSync(join(state, "engines", HASH), { recursive: true });
  writeFileSync(join(state, "engines", HASH, "engine.json"), JSON.stringify({ sha: SHA, sourceHash: HASH, builtAt: Date.now() }));
  writeFileSync(planDestinationPath(state), JSON.stringify({ repository: OPS_REPOSITORY, kinds: ["task"] }));
  const rows: Row[] = [];
  const reservation = {
    id: "reservation-1", workerClass: "implement", estimateMib: 1, estimateSource: "default", bindRoot: () => {}, releaseOccupancy: () => {},
  } as unknown as LearnedReservation;
  const ports: SpawnRunChildPorts = {
    mainSha: async () => SHA, engine: { isCurrent: () => true }, reserve: async () => reservation, probe, pollMs: 20, watch: false,
    opsOffer,
  };
  const fd3 = new PassThrough();
  const received: Buffer[] = [];
  fd3.on("data", (chunk: Buffer) => { received.push(chunk); });
  const ended = new Promise<void>((resolve) => { fd3.on("end", resolve); });
  let spawnOptions: Parameters<NonNullable<SpawnRunChildPorts["spawn"]>>[2] | undefined;
  const launched = await spawnRunChild({
    taskId, stateRoot: state, repoDir: root, root, options: { skipGitSync: false },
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

function assertRefused({ spawnOptions, rows, spec, received, fd3 }: Awaited<ReturnType<typeof launchWith>>, bytes: number) {
  assert.equal(spawnOptions?.offerPipe, undefined, "the child is started without the fd-3 pipe");
  assert.equal(spec.opsCatalogBlobsOffered, undefined, "the spec does not say an offer is coming");
  assert.equal(fd3.writableLength + received.length, 0, "no byte reached the child");
  const refusals = rows.filter((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP);
  assert.equal(refusals.length, 1, "the refusal is ledgered once");
  assert.equal(refusals[0]?.task_id, OPS_TASK);
  assert.match(String(refusals[0]?.reason), /OPS_CATALOG_MAX_OFFER_BYTES/, "the breached ceiling is named");
  assert.match(String(refusals[0]?.reason), new RegExp(`\\b${OPS_CATALOG_MAX_OFFER_BYTES} bytes\\b`), "the ceiling value is recorded");
  assert.match(String(refusals[0]?.reason), new RegExp(`\\b${bytes} bytes\\b`), "and the size that breached it");
  assert.ok(rows.some((row) => row.step === "run_child.spawned"), "positive control: the child still starts, as it does with no offer");
}

test("W1-T15145 criterion 1: run-child refuses an offer above a traced ceiling before it writes any byte to the child, and names it", async () => {
  const oversize = Buffer.alloc(OPS_CATALOG_MAX_OFFER_BYTES + 1, 0x61);
  assertRefused(await launchWith("over", () => oversize), oversize.length);
});

test("W1-T15145 criterion 2: run-child offers a child task unchanged when every ceiling holds", async () => {
  const atCeiling = Buffer.alloc(OPS_CATALOG_MAX_OFFER_BYTES, 0x62);
  const { spawnOptions, rows, spec, received, ended } = await launchWith("within", () => atCeiling);
  await ended;
  assert.equal(spawnOptions?.offerPipe, true, "the child is spawned with the fd-3 pipe");
  assert.equal(spec.opsCatalogBlobsOffered, true, "the spec says an offer is coming");
  assert.ok(Buffer.concat(received).equals(atCeiling), "every byte of the offer reached the child, unchanged");
  assert.equal(rows.some((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP), false, "nothing is ledgered as unsent");
});

async function keepCatalogWithOfferSize(size: number): Promise<Buffer> {
  const header = (blobs: ReadonlyArray<readonly [string, number]>) => `${JSON.stringify({ repositoryId: OPS_REPOSITORY_ID, blobs })}\n`;
  const task = `- id: ${OPS_TASK}\n  title: ops task\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [src/a.ts]\n  rationale: r\n`;
  const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");
  const blobLength = Math.floor(size / 4);
  const headerLength = Buffer.byteLength(header(Array.from({ length: 4 }, () => [SHA, blobLength])));
  const blobs = Array.from({ length: 4 }, (_, index) => {
    const length = index === 3 ? size - 3 * blobLength - headerLength : blobLength;
    const prefix = `# ${index} `;
    const suffix = `\n${index === 0 ? task : "[]\n"}`;
    const text = prefix + "x".repeat(length - Buffer.byteLength(prefix + suffix)) + suffix;
    return { length, sha: sha1(`blob ${length}\0${text}`), bytes: Buffer.from(text) };
  });
  const expected = Buffer.concat([Buffer.from(header(blobs.map(({ sha, length }) => [sha, length]))), ...blobs.map(({ bytes }) => bytes)]);
  assert.equal(expected.length, size, "the framed offer, including the header, has the requested size");

  const repo = `repos/${OPS_REPOSITORY}`;
  const commit = sha1(`commit ${size}`);
  const root = sha1(`root ${size}`);
  const plan = sha1(`plan ${size}`);
  const shards = sha1(`shards ${size}`);
  const tree = (path: string, sha: string) => ({ path, sha, type: "tree", mode: "040000" });
  const blob = (path: string, sha: string) => ({ path, sha, type: "blob", mode: "100644" });
  const response = (sha: string, tree: unknown[]) => ({ sha, tree, truncated: false });
  const routes = [
    ["/git/ref/heads/main", { object: { type: "commit", sha: commit } }],
    [`/git/commits/${commit}`, { sha: commit, tree: { sha: root } }],
    [`/git/trees/${root}`, response(root, [tree("plan", plan)])],
    [`/git/trees/${plan}`, response(plan, [blob("tasks.yaml", blobs[0]!.sha), tree("tasks.d", shards)])],
    [`/git/trees/${shards}`, response(shards, blobs.slice(1).map(({ sha }, index) => blob(`${index}.yaml`, sha)))],
    ...blobs.map(({ sha, length, bytes }) => [`/git/blobs/${sha}`, { sha, encoding: "base64", size: length, content: bytes.toString("base64") }] as const),
    ["", { id: OPS_REPOSITORY_ID, full_name: OPS_REPOSITORY, default_branch: "main" }],
  ] as const;
  await withGhShim(routes.map(([path, body]) => ({ when: repo + path, stdout: JSON.stringify(body) })), async () => {
    const restoreReadGap = removeGithubReadGap();
    try {
      const snapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPOSITORY });
      assert.equal(snapshot.outcome, "ok", `${snapshot.outcome} at ${snapshot.refusalStage}`);
      assert.ok(snapshot.plan?.byId.has(OPS_TASK), "the default API kept the catalog for the child task");
    } finally {
      restoreReadGap();
    }
  });
  return expected;
}

test("W1-T18818 criterion 1: the production offer path ledgers an over-ceiling offer as unsent, naming the ceiling and its size", async () => {
  const oversize = OPS_CATALOG_MAX_OFFER_BYTES + 1;
  await keepCatalogWithOfferSize(oversize);
  assert.equal(keptOpsCatalogBlobsForChild(OPS_TASK), undefined, "the capped helper still returns no offer");
  assertRefused(await launchWith("default-over"), oversize);
});

test("W1-T18818 criterion 2: an offer at the ceiling reaches the child byte-for-byte on the production path", async () => {
  const expected = await keepCatalogWithOfferSize(OPS_CATALOG_MAX_OFFER_BYTES);
  const { spawnOptions, rows, spec, received, ended } = await launchWith("default-at");
  assert.equal(spawnOptions?.offerPipe, true);
  assert.equal(spec.opsCatalogBlobsOffered, true);
  await ended;
  assert.ok(Buffer.concat(received).equals(expected), "every framed byte reached fd 3 unchanged");
  assert.equal(rows.some((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP), false);
});

test("W1-T18818 criterion 3: an injected over-ceiling offer is refused once and the child still starts without the pipe", async () => {
  const oversize = Buffer.alloc(OPS_CATALOG_MAX_OFFER_BYTES + 1);
  assertRefused(await launchWith("injected-over", () => oversize), oversize.length);
});

test("W1-T18818 criterion 4: a task the public plan holds is offered nothing and the offer port is not consulted", async (t) => {
  const opsOffer = t.mock.fn(() => Buffer.from("offer"));
  const { spawnOptions, rows, spec, received } = await launchWith("public-task", opsOffer, TASKS[0]!.id);
  assert.equal(opsOffer.mock.callCount(), 0);
  assert.equal(spawnOptions?.offerPipe, undefined);
  assert.equal(spec.opsCatalogBlobsOffered, undefined);
  assert.equal(received.length, 0);
  assert.equal(rows.some((row) => row.step === RUN_CHILD_OPS_BLOBS_UNSENT_STEP), false);
});
