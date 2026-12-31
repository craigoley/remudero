#!/usr/bin/env node
// scripts/daemon-heap-census.mts — W1-T9647: THE OFFLINE CENSUS OF WHAT HOLDS THE DAEMON'S HEAP.
//
// NEVER run by the daemon, and never pointed at a live process. It builds each holder the daemon keeps, at
// production scale, in THIS private process, and measures what the holder RETAINS: collect twice and read the heap,
// drop the holder, collect twice and read again (src/lib/daemon-memory-census.ts measureHeapHolders). A module graph
// and Node's source-map cache cannot be dropped in-process, so each is measured in a fresh child process of its own.
// Heap snapshots and forced collections are allowed HERE only (operator rule, 2026-10-15).
//
//   node --expose-gc --import tsx scripts/daemon-heap-census.mts --out <dir> (--synthetic <work dir> | --state <private copy root>)
//        [--plan plan/tasks.yaml] [--live-set-bytes N] [--rotations N] [--rows-per-rotation N] [--closed-prs N]
//        [--body-chars N] [--issues N] [--owner o --repo r] [--write-calibration] [--snapshot] [--skip <name,...>]
//
// --synthetic writes a production-scale corpus into <work dir>/state: N gzipped rotations of the daemon-read steps
// at their observed shares plus padding rows, a live file, and a board snapshot cache of closed PRs and issues.
// Defaults are the shape OBSERVED on the fleet host (sources inline below). --state reads a PRIVATE COPY (never the
// live state dir: the census writes rotation digests under <root>/state/cache).
//
// Output: <out>/census.json (the ranking, each proposed_task stub and the calibration) and <out>/census.md (the
// ranked table). THE RULE: every holder marked **file** becomes its own filed task, citing its census line and its
// daemon.memory holder series (see src/lib/daemon-memory-census.ts's module doc).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setFlagsFromString, writeHeapSnapshot } from "node:v8";
import { gzipSync } from "node:zlib";
import type { DaemonMemoryGrowthRow } from "../src/lib/daemon-memory-census.js";
import { buildChildEntries } from "./build-child-entries.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const num = (name: string, fallback: number): number => Number(flag(name) ?? fallback);
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) {
  console.error("daemon-heap-census: run with node --expose-gc --import tsx (it measures retained heap by collecting)");
  process.exit(2);
}
// V8 drops the bytecode of functions that have not run for a few collections. With run-task.ts loaded that can fall
// between the held and the dropped reading, and would be charged to the holder.
setFlagsFromString("--no-flush-bytecode");
const out = flag("--out");
const synthetic = flag("--synthetic");
const stateCopy = flag("--state");
if (!out || (!synthetic && !stateCopy)) {
  console.error("usage: node --expose-gc --import tsx scripts/daemon-heap-census.mts --out <dir> (--synthetic <work dir> | --state <private copy root>)");
  process.exit(2);
}
const skip = new Set((flag("--skip") ?? "").split(",").filter(Boolean));
const owner = flag("--owner") ?? "craigoley";
const repo = flag("--repo") ?? "remudero";
const census = await import("../src/lib/daemon-memory-census.ts");
const { createIncrementalLedgerUnion, createLedgerRotationMemo, ledgerRotationEntries, readLedgerUnionRecordsSync } = await import("../src/lib/ledger-union.ts");
const { loadPlan } = await import("../src/lib/plan.ts");
const { createBoardSnapshotCache } = await import("../src/lib/board-snapshot-cache.ts");
const { createEscalationTriageHistoryReader, ESCALATION_TRIAGE_EVIDENCE_SLICE, ESCALATION_TRIAGE_HISTORY_SLICE, ESCALATION_REJUDGED_STEP } =
  await import("../src/lib/sweep.ts");
const { isMergeCreditLine } = await import("../src/lib/status.ts");
const { DISPATCH_VALUE_LEDGER_STEPS } = await import("../src/lib/dispatch-value.ts");
const { projectDispatchLedgerRow } = await import("../src/run-task.ts");

const DISPATCH_STEPS = [...DISPATCH_VALUE_LEDGER_STEPS, "dispatch.cost_of_delay.fallback", "dispatch.cost_of_delay.ready", "dispatch.refused_already_merged"];
const log = (line: string): void => console.error(`[census] ${line}`);

type SnapshotNode = { id: number; type: string; name: string; self_size: number };
type SnapshotEdge = { type: string; name_or_index: string | number };
type ObservedRetainerPath = { nodes: SnapshotNode[]; edges: SnapshotEdge[] };

function observedRetainerPaths(path: string) {
  const { snapshot, nodes, edges, strings } = JSON.parse(readFileSync(path, "utf8")) as {
    snapshot: { meta: { node_fields: string[]; node_types: (string | string[])[]; edge_fields: string[]; edge_types: (string | string[])[] } };
    nodes: number[]; edges: number[]; strings: string[];
  };
  const meta = snapshot.meta, nw = meta.node_fields.length, ew = meta.edge_fields.length;
  const field = (fields: string[], name: string): number => {
    const at = fields.indexOf(name);
    if (at < 0) throw new Error(`heap snapshot is missing field ${name}`);
    return at;
  };
  const nt = field(meta.node_fields, "type"), nn = field(meta.node_fields, "name"), ni = field(meta.node_fields, "id");
  const ns = field(meta.node_fields, "self_size"), nc = field(meta.node_fields, "edge_count");
  const et = field(meta.edge_fields, "type"), en = field(meta.edge_fields, "name_or_index"), to = field(meta.edge_fields, "to_node");
  const nodeTypes = meta.node_types[nt], edgeTypes = meta.edge_types[et];
  if (!Array.isArray(nodeTypes) || !Array.isArray(edgeTypes) || !nodes.length || nodes.length % nw || edges.length % ew) {
    throw new Error("unsupported heap snapshot layout");
  }
  const limits = { paths: 20, edges_per_path: 16, label_chars: 120 };
  const count = nodes.length / nw;
  const starts = new Uint32Array(count + 1);
  for (let n = 0; n < count; n++) starts[n + 1] = starts[n]! + nodes[n * nw + nc]! * ew;
  if (starts[count] !== edges.length) throw new Error("heap snapshot edge counts do not match");
  const parent = new Int32Array(count).fill(-1), via = new Int32Array(count), depth = new Uint32Array(count);
  const queue = new Uint32Array(count);
  parent[0] = 0;
  queue[0] = 0;
  let tail = 1;
  // Breadth first from V8's synthetic root: keep one shortest observed path per node, never a weak/shortcut link.
  for (let head = 0; head < tail; head++) {
    const from = queue[head]!;
    for (let e = starts[from]!; e < starts[from + 1]!; e += ew) {
      const type = edgeTypes[edges[e + et]!];
      if (type === "weak" || type === "shortcut") continue;
      const target = edges[e + to]! / nw;
      if (!Number.isInteger(target) || target < 0 || target >= count) throw new Error("invalid heap snapshot edge target");
      if (parent[target] !== -1) continue;
      parent[target] = from;
      via[target] = e;
      depth[target] = depth[from]! + 1;
      queue[tail++] = target;
    }
  }
  let candidates = 0, omittedByDepth = 0;
  const selected: number[] = [];
  for (let n = 1; n < count; n++) {
    if (parent[n] === -1 || nodes[n * nw + ns]! <= 0 || nodeTypes[nodes[n * nw + nt]!] === "synthetic") continue;
    candidates++;
    if (depth[n]! > limits.edges_per_path) { omittedByDepth++; continue; }
    selected.push(n);
    selected.sort((a, b) => nodes[b * nw + ns]! - nodes[a * nw + ns]! || a - b);
    if (selected.length > limits.paths) selected.pop();
  }
  const label = (text: string): string => text.length > limits.label_chars ? `${text.slice(0, limits.label_chars - 1)}…` : text;
  const node = (n: number): SnapshotNode => ({ id: nodes[n * nw + ni]!, type: nodeTypes[nodes[n * nw + nt]!]!,
    name: label(strings[nodes[n * nw + nn]!]!), self_size: nodes[n * nw + ns]! });
  const paths: ObservedRetainerPath[] = selected.map((target) => {
    const chain = [target];
    while (chain[chain.length - 1] !== 0) chain.push(parent[chain[chain.length - 1]!]!);
    chain.reverse();
    return { nodes: chain.map(node), edges: chain.slice(1).map((n) => {
      const e = via[n]!, type = edgeTypes[edges[e + et]!]!, name = edges[e + en]!;
      return { type, name_or_index: type === "element" || type === "hidden" ? name : label(strings[name]!) };
    }) };
  });
  return { snapshot_file: path,
    scope: "Observed in the offline census process after measurements; measuring children are excluded.",
    selection: "One shortest root path per reachable non-synthetic node with positive shallow size; largest shallow sizes first. Weak and shortcut edges excluded. These paths do not establish retained sizes or daemon causes. Labels may be truncated.",
    limits, candidate_paths: candidates, omitted_paths: candidates - paths.length, omitted_by_depth: omittedByDepth, paths };
}

function renderRetainerPaths(report: ReturnType<typeof observedRetainerPaths>): string {
  const lines = ["", "## Observed retainer paths", "", report.scope, report.selection,
    `Paths shown: ${report.paths.length}; paths omitted: ${report.omitted_paths} (${report.omitted_by_depth} exceed ${report.limits.edges_per_path} edges).`,
    `Limits: ${report.limits.paths} paths, ${report.limits.edges_per_path} edges per path, ${report.limits.label_chars} characters per label.`,
    `Snapshot: ${report.snapshot_file}`, ""];
  for (const path of report.paths) lines.push("```json", JSON.stringify(path).replace(/`/g, "\\u0060"), "```", "");
  return `${lines.join("\n")}\n`;
}

// ── the corpus ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The synthetic shape. OBSERVED: 369 rotations in the core state dir (listing, 2026-10-15 19:25Z); 3.97 M lines over
 * 446 rotations, 1.78 GB decompressed, 61,803 dispatch-selection rows kept (createIncrementalLedgerUnion's doc,
 * 2026-10-10) → ~8,900 rows a rotation, ~450 bytes a row, dispatch steps 1.56% of rows; the board snapshot file is
 * 37 MB, and PR numbers pass 12,100 (→ ~12,000 closed rows of ~2.6 KB body); the label-scoped issue set measured ~524
 * rows (open-prs-rest.ts, 2026-08-24). INFERRED (no read of the live corpus was made): the shares of the escalation
 * and fix steps and the merged share of verdicts.
 */
const shape = {
  rotations: num("--rotations", 369),
  rowsPerRotation: num("--rows-per-rotation", 8_900),
  liveRows: num("--live-rows", 18_000),
  closedPrs: num("--closed-prs", 12_000),
  bodyChars: num("--body-chars", 2_600),
  issues: num("--issues", 600),
  shares: {
    "run.start": 0.006, verdict: 0.008, "verdict.merged": 0.0015, "dispatch.cost_of_delay.fallback": 0.0001, "dispatch.cost_of_delay.ready": 0.0001,
    "dispatch.refused_already_merged": 0.0001, "escalation.issue_opened": 0.0008, "escalation.demoted": 0.0004, "escalation.auto_resolve_started": 0.0004,
    [ESCALATION_REJUDGED_STEP]: 0.0008, "fix.dispatch": 0.003, "escalation.auto_resolve_attempted": 0.0004, "panel.escalation_marked_handled": 0.0002,
  } as Record<string, number>,
};

let counter = 0;
const word = (n: number): string => {
  counter = (counter * 1103515245 + 12345) & 0x7fffffff;
  const base = counter.toString(36).padEnd(8, "q");
  return base.repeat(Math.ceil(n / base.length)).slice(0, n);
};

function syntheticRow(step: string, ts: string, i: number): Record<string, unknown> {
  const task = `W1-T${1000 + (i % 8_700)}`;
  const head = { ts, host: "db7831712bc4", actor: "daemon", actor_pid: 4960, run_id: `${task}-${word(10)}`, task_id: task, step };
  switch (step) {
    case "run.start": return { ...head, task_class: "implement", stage: "start", key: word(16), reason: word(60) };
    case "verdict": return { ...head, verdict: i % 3 === 0 ? "merged" : "failed", cost_usd: (i % 97) / 7, stage: "review", reason: word(140), pr_number: i % 12_000 };
    case "verdict.merged": return { ...head, verdict: "merged", cost_usd: (i % 89) / 5, pr_number: i % 12_000, sha: word(40) };
    case "fix.dispatch": return { ...head, pr_number: i % 12_000, fix_class: "ci", reason: word(220), issue_url: `https://github.com/${owner}/${repo}/issues/${i % 9000}` };
    default:
      if (step.startsWith("escalation.") || step.startsWith("panel.")) {
        return { ...head, issue_url: `https://github.com/${owner}/${repo}/issues/${i % 9000}`, triage_subject: word(90), state_key: word(24), reason: word(200) };
      }
      if (step.startsWith("dispatch.")) return { ...head, key: word(64), reasons: [word(40), word(40)], plan_tree_sha: word(40) };
      return { ...head, step: `sweep.noise_${i % 37}`, detail: word(300), n: i };
  }
}

function syntheticLines(rows: number, startMs: number): string {
  const steps = Object.entries(shape.shares);
  const lines: string[] = [];
  for (let i = 0; i < rows; i++) {
    const ts = new Date(startMs + i * 40).toISOString();
    let pick = ((i * 2654435761) >>> 0) / 2 ** 32;
    let step = "noise";
    for (const [name, share] of steps) {
      if (pick < share) { step = name; break; }
      pick -= share;
    }
    lines.push(JSON.stringify(syntheticRow(step, ts, i)));
  }
  return `${lines.join("\n")}\n`;
}

function writeSyntheticCorpus(root: string): void {
  const stateDir = join(root, "state");
  if (existsSync(join(stateDir, "ledger.ndjson"))) {
    log(`reusing the synthetic corpus at ${stateDir}`);
    return;
  }
  mkdirSync(stateDir, { recursive: true });
  let ms = Date.parse("2026-09-01T00:00:00.000Z");
  for (let r = 0; r < shape.rotations; r++) {
    const body = syntheticLines(shape.rowsPerRotation, ms);
    ms += shape.rowsPerRotation * 40 + 1000;
    writeFileSync(join(stateDir, `ledger.${new Date(ms).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`), gzipSync(body, { level: 1 }));
  }
  writeFileSync(join(stateDir, "ledger.ndjson"), syntheticLines(shape.liveRows, ms + 10_000));
  // The board snapshot cache, written through the cache's own commit so its on-disk format is the real one.
  const cache = createBoardSnapshotCache(root, owner, repo);
  const pr = (n: number) => ({ number: n, url: `https://github.com/${owner}/${repo}/pull/${n}`, state: n % 5 === 0 ? "CLOSED" : "MERGED",
    headRefName: `run-W1-T${n}-${1760000000000 + n}`, headRefOid: word(40), body: word(shape.bodyChars), autoMergeRequest: null,
    title: `feat(x): ${word(70)}`, updatedAt: new Date(ms - n * 1000).toISOString(), mergedAt: new Date(ms - n * 1000).toISOString(),
    createdAt: new Date(ms - n * 2000).toISOString() });
  cache.commitClosed(Array.from({ length: shape.closedPrs }, (_, i) => pr(i + 1)));
  cache.commitIssues(Array.from({ length: shape.issues }, (_, i) => ({ number: 20_000 + i, url: `https://github.com/${owner}/${repo}/issues/${20_000 + i}`,
    state: "closed", title: word(80), updatedAt: new Date(ms - i * 1000).toISOString() })));
  log(`wrote ${shape.rotations} rotations x ${shape.rowsPerRotation} rows, ${shape.liveRows} live rows, ${shape.closedPrs} closed PRs, ${shape.issues} issues`);
}

const corpusRoot = resolve(synthetic ?? stateCopy!);
if (synthetic) writeSyntheticCorpus(corpusRoot);
const stateDir = join(corpusRoot, "state");
if (!existsSync(join(stateDir, "ledger.ndjson"))) {
  console.error(`daemon-heap-census: no ledger at ${stateDir}`);
  process.exit(2);
}
const rotationEntries = ledgerRotationEntries(readdirSync(stateDir), stateDir);

// ── the live set the shares are taken of ──────────────────────────────────────────────────────────────────────────

/** OBSERVED 2026-10-15: daemon.slack_reclaim heap_used_after_bytes p50 867 MiB (n=282), the W1-T9647 filing. */
const liveSetBytes = num("--live-set-bytes", 867 * 1024 * 1024);

// ── the holders ──────────────────────────────────────────────────────────────────────────────────────────────────

const planPath = resolve(flag("--plan") ?? join(ROOT, "plan", "tasks.yaml"));
let heldPlan: { tasks: unknown[] } | undefined;
const planFiles = ["src/lib/plan.ts", "src/lib/daemon.ts", "src/run-task.ts", "src/lib/read-plane.ts"];

interface MapHeapReading { maps_bytes: number; mapping_bytes: number }

const countSource = JSON.stringify(pathToFileURL(join(ROOT, "src", "lib", "source-map-count.ts")).href);
const settleChild = "const settle = () => { gc(); gc(); return process.memoryUsage().heapUsed; };";

function heapChild<T>(label: string, code: string): T {
  const run = spawnSync(process.execPath, ["--expose-gc", "--enable-source-maps", "--import", "tsx", "--input-type=module", "-e", code],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const line = run.stdout?.trim().split("\n").at(-1) ?? "";
  if (run.status !== 0 || !line.startsWith("{")) throw new Error(`${label} child failed (${run.status}): ${run.stderr?.slice(-400)}`);
  return JSON.parse(line) as T;
}

type ModuleHeapReading = MapHeapReading & {
  modules: number; graph_bytes: number; maps_parsed: number; maps_sized: number; bytecode_bytes: number; script_source_bytes: number;
};

/** A fresh child process importing the daemon's entry: what the module graph and its source maps retain. */
function moduleChild(): ModuleHeapReading {
  const code = `
    import { registerHooks, findSourceMap } from "node:module";
    import { getHeapCodeStatistics } from "node:v8";
    const loaded = new Set();
    registerHooks({ load(url, context, next) { if (url.startsWith("file:")) loaded.add(url); return next(url, context); } });
    ${settleChild}
    const before = settle();
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "src", "run-task.ts")).href)});
    const { sourceMapMappingBytes } = await import(${countSource});
    const afterImport = settle();
    const code = getHeapCodeStatistics();
    let parsed = 0;
    let sized = 0;
    let mappingBytes = 0;
    for (const url of loaded) {
      const map = findSourceMap(url);
      if (!map) continue;
      parsed += 1;
      const bytes = sourceMapMappingBytes(map);
      if (bytes === undefined) continue;
      sized += 1;
      mappingBytes += bytes;
    }
    const afterMaps = settle();
    console.log(JSON.stringify({ modules: loaded.size, graph_bytes: afterImport - before, maps_parsed: parsed, maps_bytes: afterMaps - afterImport,
      maps_sized: sized, mapping_bytes: mappingBytes,
      bytecode_bytes: code.bytecode_and_metadata_size, script_source_bytes: code.external_script_source_size, source_maps_enabled: process.sourceMapsEnabled }));
    process.exit(0);`;
  return heapChild("module graph", code);
}
let moduleReading: ReturnType<typeof moduleChild> | undefined;
const moduleRead = (): ReturnType<typeof moduleChild> => (moduleReading ??= moduleChild());

async function bundleChild(): Promise<MapHeapReading> {
  const dir = mkdtempSync(join(ROOT, ".heap-census-bundle-"));
  try {
    await buildChildEntries({ root: ROOT, outDir: dir, layoutDir: dir, entries: [{ name: "run-task", source: "src/run-task.ts" }], workers: [] });
    const url = JSON.stringify(pathToFileURL(join(dir, "run-task.mjs")).href);
    return heapChild("linked bundle", `
      import { findSourceMap } from "node:module";
      import { sourceMapMappingBytes } from ${countSource};
      await import(${url});
      ${settleChild}
      const before = settle();
      // Force Node's parse for calibration even when the indexed formatter handles the real daemon's stacks.
      const mappingBytes = sourceMapMappingBytes(findSourceMap(${url}));
      console.log(JSON.stringify({ maps_bytes: settle() - before, mapping_bytes: mappingBytes }));
      process.exit(0);`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function mapByteCalibration(samples: readonly MapHeapReading[], sha: string, date: string): import("../src/lib/daemon-memory-census.js").CensusCalibration {
  if (samples.some(({ maps_bytes, mapping_bytes }) => !(maps_bytes > 0 && mapping_bytes > 0))) {
    throw new Error(`source-map calibration requires both heap growth and mapping bytes: ${JSON.stringify(samples)}`);
  }
  const entries = samples.reduce((sum, sample) => sum + sample.mapping_bytes, 0);
  const ratio = samples.reduce((sum, sample) => sum + sample.maps_bytes, 0) / entries;
  const spread = Math.max(...samples.map((sample) => Math.abs(sample.maps_bytes / sample.mapping_bytes / ratio - 1)));
  return { per_entry_bytes: ratio, entries, spread, census_sha: sha.slice(0, 12), census_date: date };
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Collect until the heap stops moving, so work still finishing in the background is in no holder's reading. */
async function collectUntilSteady(): Promise<void> {
  let last = Number.POSITIVE_INFINITY;
  for (let round = 0, steady = 0; round < 20 && steady < 2; round++) {
    await pause(25);
    gc!();
    const used = process.memoryUsage().heapUsed;
    steady = Math.abs(used - last) < 64 * 1024 ? steady + 1 : 0;
    last = used;
  }
}

type BoardChannel = "closed" | "issues";

/** One channel's rows from a one-shot loader, and weak references to the other channel's map and first row. Its own
 *  synchronous frame, so that no async frame keeps a stale reference to the rows that are not measured. */
function loadBoardChannel(channel: BoardChannel): { value: unknown; entries: number; others: WeakRef<object>[] } {
  const cache = createBoardSnapshotCache(corpusRoot, owner, repo);
  const { closed, issues } = cache.rows!();
  if (!cache.release!()) throw new Error("census cache still owns pending writes");
  const [value, other] = channel === "closed" ? [closed, issues] : [issues, closed];
  const first = other?.values().next().value;
  return { value, entries: value?.size ?? 0, others: [other, first].filter((held) => held !== undefined).map((held) => new WeakRef<object>(held)) };
}
const collected = (refs: readonly WeakRef<object>[]): boolean => refs.every((ref) => ref.deref() === undefined);

/** Hold one channel's rows and wait until the other channel's are collected. The wait is bounded and changes nothing
 *  that is reachable: rows the held channel really pins outlive it, and are then counted in its reading. */
async function holdBoardChannel(channel: BoardChannel): Promise<{ value: unknown; entries: number }> {
  const loaded = loadBoardChannel(channel);
  let rounds = 0;
  for (; rounds < 60 && !collected(loaded.others); rounds++) {
    await pause(50);
    gc!();
  }
  log(`${channel} rows held: the other channel's rows ${collected(loaded.others) ? "were collected" : "are STILL REACHABLE"} after ${rounds} collections`);
  return { value: loaded.value, entries: loaded.entries };
}

let creditMemoKeep: unknown;
const specs: import("../src/lib/daemon-memory-census.ts").CensusHolderSpec[] = [
  {
    name: "plan parse (loadPlan)", holder: "plan-copies", calibrationKey: "plan.task", files: planFiles,
    build: () => {
      const plan = loadPlan(planPath) as unknown as { tasks: unknown[] };
      return { value: plan, entries: plan.tasks.length };
    },
  },
  {
    name: "tick-read plan clone (structuredClone)", holder: "plan-copies", files: ["src/lib/read-plane.ts", "src/run-task.ts"],
    build: () => {
      heldPlan ??= loadPlan(planPath) as unknown as { tasks: unknown[] };
      gc();
      return { value: structuredClone({ plan: heldPlan }), entries: heldPlan.tasks.length };
    },
  },
  {
    name: "dispatch-selection union (dispatch-value)", holder: "incremental-union:dispatch-value", files: ["src/run-task.ts", "src/lib/ledger-union.ts"],
    build: () => {
      const union = createIncrementalLedgerUnion({ holder: "census-dispatch-value", reducerVersion: "2", project: projectDispatchLedgerRow });
      const read = union(stateDir, { step: DISPATCH_STEPS, refuseIncomplete: true });
      return { value: union, entries: read.rows.length };
    },
  },
  {
    name: "escalation-triage history reader", holder: "incremental-union:sweep.escalation-triage-history", files: ["src/lib/sweep.ts"],
    build: async () => {
      const reader = createEscalationTriageHistoryReader({ slice: { ...ESCALATION_TRIAGE_HISTORY_SLICE, holder: "census-escalation-triage-history" } });
      const read = await reader(stateDir);
      return { value: reader, entries: read.rows.length };
    },
  },
  {
    name: "escalation-triage evidence reader", holder: "incremental-union:run-task.escalation-triage-evidence", files: ["src/lib/sweep.ts", "src/run-task.ts"],
    build: async () => {
      const reader = createEscalationTriageHistoryReader({ slice: { ...ESCALATION_TRIAGE_EVIDENCE_SLICE, holder: "census-escalation-triage-evidence" } });
      const read = await reader(stateDir);
      return { value: reader, entries: read.rows.length };
    },
  },
  {
    name: "merge-credit rotation memo (status.ts creditScanMemo, one of two)", holder: "rotation-memo:status.ts", files: ["src/lib/status.ts"],
    build: async () => {
      const memo = createLedgerRotationMemo((rows) => rows.filter(isMergeCreditLine), { pattern: /verdict/ });
      await memo.load(rotationEntries);
      creditMemoKeep = memo;
      return { value: memo, entries: memo.retention().rows };
    },
    drop: () => { creditMemoKeep = undefined; },
  },
  {
    name: "board snapshot cache, closed PR rows with bodies (rows().closed)", holder: "board-snapshot.closed", calibrationKey: "board.closed-pr",
    files: ["src/lib/board-snapshot-cache.ts", "src/lib/open-prs-rest.ts", "src/lib/status.ts"],
    build: () => holdBoardChannel("closed"),
  },
  {
    name: "board snapshot cache, issue rows (rows().issues)", holder: "board-snapshot.issues",
    files: ["src/lib/board-snapshot-cache.ts", "src/lib/open-prs-rest.ts"],
    build: () => holdBoardChannel("issues"),
  },
  {
    name: "gateway closed-PR seed (closedSeed() copy held by buildBatchedGithub's knownBoardPrs)", holder: "gateway.known-board-prs (not on the row)",
    files: ["src/lib/status.ts", "src/lib/board-snapshot-cache.ts"],
    build: () => {
      const seed = createBoardSnapshotCache(corpusRoot, owner, repo).closedSeed();
      return { value: seed, entries: seed?.size ?? 0 };
    },
  },
  {
    name: "module graph imported under tsx (src/run-task.ts)", holder: "unattributed (code and module state)", files: ["bin/rmd", "src/run-task.ts"],
    measure: async () => {
      const read = moduleRead();
      return { entries: read.modules, retained_bytes: read.graph_bytes, grown_bytes: read.graph_bytes };
    },
  },
  {
    name: "source-map cache, every loaded module's map parsed", holder: "source-map-cache", calibrationKey: "source-maps.module",
    files: ["src/lib/read-plane.ts", "src/lib/worker-heaps.ts", "bin/rmd"],
    measure: async () => {
      const read = moduleRead();
      return { entries: read.maps_parsed, retained_bytes: read.maps_bytes, grown_bytes: read.maps_bytes };
    },
  },
].filter((spec) => !skip.has(spec.holder) && !skip.has(spec.name));

// EACH IN-PROCESS HOLDER IS MEASURED IN A FRESH CHILD (`--only <name>`): measured one after another in one process,
// a holder's figure moved with the holders measured before it (issue rows read 0 MiB alone and 37 MiB after the
// closed rows), so no holder's reading may depend on another's.
const only = flag("--only");
if (only !== undefined) {
  const spec = specs.find((candidate) => candidate.name === only);
  if (!spec) throw new Error(`no census holder named ${only}`);
  const [reading] = await census.measureHeapHolders([spec], { collect: collectUntilSteady, heapUsed: () => process.memoryUsage().heapUsed, log });
  process.stdout.write(`CENSUS-READING ${JSON.stringify(reading)}\n`);
  process.exit(0);
}
// A compile job still running on another thread keeps the objects it was given alive, and can hang process.exit
// (NODE_EXIT_DEADLOCK_WORKAROUND_ARGS in scripts/test-tier-manifest.mjs), so a measuring child compiles on its own thread.
const childArgs = (name: string): string[] => [...process.execArgv, "--no-concurrent-sparkplug", "--no-concurrent-recompilation", fileURLToPath(import.meta.url), ...args.filter((arg) => arg !== "--write-calibration" && arg !== "--snapshot"), "--only", name];
for (const spec of specs) {
  if (spec.measure) continue;
  const name = spec.name;
  spec.measure = async () => {
    const run = spawnSync(process.execPath, childArgs(name), { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const line = run.stdout.split("\n").find((candidate) => candidate.startsWith("CENSUS-READING "));
    if (run.status !== 0 || !line) throw new Error(`census child for ${name} failed (${run.status}): ${run.stderr.slice(-400)}`);
    const reading = JSON.parse(line.slice("CENSUS-READING ".length)) as { entries: number; retained_bytes: number; grown_bytes: number; error?: string };
    if (reading.error) throw new Error(reading.error);
    log(`${name}: entries=${reading.entries} retained=${Math.round(reading.retained_bytes / 1048576)} MiB (own process)`);
    return { entries: reading.entries, retained_bytes: reading.retained_bytes, grown_bytes: reading.grown_bytes };
  };
}

// ── run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const started = Date.now();
const measured = await census.measureHeapHolders(specs, { collect: () => gc(), heapUsed: () => process.memoryUsage().heapUsed, log });
const memoryHistory = readLedgerUnionRecordsSync(stateDir, { step: census.DAEMON_MEMORY_STEP, refuseIncomplete: true });
if (!memoryHistory.ok) throw new Error(`unreadable daemon.memory history: ${memoryHistory.unread.join(", ")}`);
const sha = (spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout ?? "").trim() || "unknown";
const date = new Date().toISOString().slice(0, 10);
const ranking = census.rankHeapCensus(measured, { liveSetBytes, censusSha: sha, censusDate: date,
  memoryRows: memoryHistory.rows.filter((row): row is Record<string, unknown> & DaemonMemoryGrowthRow =>
    row.step === census.DAEMON_MEMORY_STEP),
  corpus: synthetic ? `synthetic corpus ${shape.rotations}x${shape.rowsPerRotation} rows, ${shape.closedPrs} closed PRs` : `private state copy ${stateCopy}` });
const writeCalibration = args.includes("--write-calibration");
const calibration = census.calibrationFrom(ranking);
const bundleReading = writeCalibration ? await bundleChild() : undefined;
if (bundleReading) {
  const modules = moduleRead();
  if (modules.maps_sized !== modules.maps_parsed) {
    throw new Error(`source-map calibration measured mapping bytes for ${modules.maps_sized} of ${modules.maps_parsed} module maps`);
  }
  calibration["source-maps.mapping-byte"] = mapByteCalibration([modules, bundleReading], sha, date);
}
mkdirSync(resolve(out), { recursive: true });
let snapshotRetainers: ReturnType<typeof observedRetainerPaths> | undefined;
if (args.includes("--snapshot")) {
  const path = writeHeapSnapshot(join(resolve(out), "census.heapsnapshot"));
  log(`heap snapshot written: ${path}`);
  snapshotRetainers = observedRetainerPaths(path);
}
writeFileSync(join(resolve(out), "census.json"), `${JSON.stringify({ ...ranking, calibration, shape: synthetic ? shape : undefined, plan: planPath,
  elapsed_ms: Date.now() - started, module_child: moduleReading, bundle_child: bundleReading, snapshot_retainer_paths: snapshotRetainers }, null, 2)}\n`);
const rendered = census.renderHeapCensus(ranking) + (snapshotRetainers ? renderRetainerPaths(snapshotRetainers) : "");
writeFileSync(join(resolve(out), "census.md"), rendered);
process.stdout.write(rendered);
if (writeCalibration) {
  const file = join(ROOT, "src", "lib", "daemon-memory-census.ts");
  const text = readFileSync(file, "utf8");
  const begin = "// census-calibration:begin\n";
  const end = "// census-calibration:end\n";
  const from = text.indexOf(begin);
  const to = text.indexOf(end);
  if (from < 0 || to < from) throw new Error("calibration markers not found");
  const merged = { ...census.DAEMON_MEMORY_CALIBRATION, ...calibration };
  const body = `export const DAEMON_MEMORY_CALIBRATION: Readonly<Record<string, CensusCalibration>> = ${JSON.stringify(merged, null, 2).replace(/"([a-z_]+)":/g, "$1:")};\n`;
  writeFileSync(file, text.slice(0, from + begin.length) + body + text.slice(to));
  log(`calibration written to ${file}`);
}
