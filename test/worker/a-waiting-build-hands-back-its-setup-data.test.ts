// test/worker/a-waiting-build-hands-back-its-setup-data.test.ts — W1-T18811: a waiting build hands back the pull request list and the ledger text it set up with.
//
// MEASURED 2026-12-25 with the real run path and real plan data: a run child waiting for its agent kept 433 MiB of private
// memory. The closed PR list with every PR's text, held twice, was 127 of it, and two copies of the ledger text were 44.
// Seven such children held 4.8 GB of the host's memory and swap. The run's own half is in
// a-run-child-releases-its-setup-before-the-agent-wait.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { boardSnapshotPath, createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { mapBoardPr } from "#src/lib/open-prs-rest.js";
import { buildBatchedGithub, type GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim, type GhShim, type GhShimRoute } from "#test/helpers/gh-shim.js";

const OWNER = "craigoley";
const REPO = "remudero";
const savedHome = process.env.HOME;
const savedPath = process.env.PATH;
const scratch: string[] = [];
const tmp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hand-back-${label}-`));
  scratch.push(dir);
  return dir;
};
afterEach(() => { process.env.HOME = savedHome; process.env.PATH = savedPath; });
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });

setFlagsFromString("--expose-gc"); // production collects through fullCollection (src/lib/agent-wait-heap.ts)
const gc = runInNewContext("gc") as () => void;
const MIB = 1024 * 1024;
/** Heap and buffers still reachable: the snapshot's lines are buffers, outside the heap. */
async function heldBytes(): Promise<number> {
  for (let i = 0; i < 4; i++) {
    gc();
    await new Promise((resolve) => setImmediate(resolve)); // a freed buffer is counted off on a later turn
  }
  const used = process.memoryUsage();
  return used.heapUsed + used.arrayBuffers;
}

const stamp = (n: number): string => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
const row = (number: number, minute: number, body = "") => ({
  number, html_url: `https://github.com/${OWNER}/${REPO}/pull/${number}`, state: "closed" as const, merged_at: stamp(minute),
  title: `pr ${number}`, body: `Remudero-Task: W1-T${number}\n${body}`, head: { ref: `run-W1-T${number}-1`, sha: String(number).padEnd(40, "0") },
  updated_at: stamp(minute), created_at: stamp(0), user: { login: "rmd-bot", type: "Bot" },
});
type Row = ReturnType<typeof row>;
const history = (count: number, body = ""): Row[] => Array.from({ length: count }, (_, i) => row(i + 1, i + 1, body));

/** GitHub's answers for `rows` at both page sizes; a longer page number is listed first, "page=1" being part of "page=14". */
function useShim(rows: Row[]): GhShim {
  const sorted = [...rows].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const routes: GhShimRoute[] = [];
  for (const [perPage, last] of [[100, Math.ceil(sorted.length / 100) + 1], [30, 3]] as const) {
    for (let page = last; page >= 1; page--) {
      routes.push({ when: `state=closed&sort=updated&direction=desc&per_page=${perPage}&page=${page}`,
        stdout: JSON.stringify(sorted.slice((page - 1) * perPage, page * perPage)) });
    }
  }
  const shim = ghShim([...routes, { when: "state=open", stdout: "[]" }, { when: "/issues?", stdout: "[]" }]);
  process.env.PATH = `${shim.dir}:${savedPath ?? ""}`;
  return shim;
}
const closedCalls = (shim: GhShim, perPage: number): number =>
  shim.calls().filter((c) => c.includes("state=closed") && c.includes(`per_page=${perPage}&`)).length;

/** A disposable instance whose snapshot file holds `rows`. */
function instance(rows: Row[]): { snapshot: string; root: string } {
  const home = tmp("home");
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root }));
  process.env.HOME = home;
  assert.equal(createBoardSnapshotCache(root, OWNER, REPO).commitClosed(rows.map(mapBoardPr)), true);
  return { root, snapshot: boardSnapshotPath(root, OWNER, REPO) };
}
type Events = Array<[string, Record<string, unknown> | undefined]>;
const gateway = (events: Events = [], extra: Parameters<typeof buildBatchedGithub>[2] = {}): GitHub =>
  buildBatchedGithub(OWNER, REPO, { commitTrailerIndex: () => null, log: (event, fields) => events.push([event, fields]), ttlMs: 3_600_000, ...extra });
const loads = (events: Events): number => events.filter(([event]) => event === "board_snapshot.loaded").length;

test("W1-T18811 criterion 1: a gateway that handed its rows back reads the same pull requests again from the snapshot", () => {
  const rows = history(250);
  instance(rows);
  const shim = useShim(rows);
  const events: Events = [];
  const github = gateway(events);
  const before = github.listMergedHeadBranches?.();
  assert.equal(before?.length, 250);
  github.releaseHeldRows?.();
  assert.deepEqual(github.listMergedHeadBranches?.(), before);
  assert.equal(github.findMergedByTrailer("W1-T7")?.number, 7);
  assert.equal(github.readFailed?.(), false);
  assert.equal(loads(events), 2, "the second read came from the file");
  assert.equal(closedCalls(shim, 100), 0, "and asked GitHub only for what changed");
});

test("W1-T18811 criterion 2: handing back frees the pull request texts and the snapshot lines", async () => {
  const rows = history(2_000, "x".repeat(10_000));
  instance(rows);
  useShim(rows);
  const github = gateway();
  // Counted in a call of its own, so no temporary of this function keeps the list.
  const count = (): number | undefined => github.listMergedHeadBranches?.()?.length;
  assert.equal(count(), 2_000);
  const held = await heldBytes();
  github.releaseHeldRows?.();
  const freed = held - (await heldBytes());
  // 20 MB of texts, held once: since W1-T18935 a gateway's cache keeps no lines beside its rows.
  assert.ok(freed > 15 * MIB, `freed ${Math.round(freed / MIB)} MiB`);
});

test("W1-T18811 criterion 3: a missing or damaged snapshot after the hand-back gives a full read of GitHub, never an empty list", () => {
  const damage: Array<[string, (path: string) => void]> = [
    ["missing", (path) => rmSync(path)],
    ["damaged", (path) => writeFileSync(path, "not json\n")],
    ["cut short", (path) => writeFileSync(path, "")],
  ];
  for (const [label, spoil] of damage) {
    const rows = history(250);
    const { snapshot } = instance(rows);
    const shim = useShim(rows);
    const github = gateway();
    const before = github.listMergedHeadBranches?.();
    github.releaseHeldRows?.();
    spoil(snapshot);
    assert.deepEqual(new Set(github.listMergedHeadBranches?.()), new Set(before), label);
    assert.equal(closedCalls(shim, 100), 3, `${label}: every closed page was read`);
  }
});

test("W1-T18811 criterion 3: with the snapshot gone and GitHub unreachable the read says it failed", () => {
  const rows = history(50);
  const { snapshot } = instance(rows);
  useShim(rows);
  const github = gateway();
  assert.equal(github.listMergedHeadBranches?.()?.length, 50);
  github.releaseHeldRows?.();
  rmSync(snapshot);
  const down = ghShim([{ when: "api", stdout: "", stderr: "HTTP 502", exit: 1 }] as GhShimRoute[]);
  process.env.PATH = `${down.dir}:${savedPath ?? ""}`;
  assert.equal(github.listMergedHeadBranches?.(), null);
  assert.equal(github.readFailed?.(), true);
});

test("W1-T18811 criterion 4: a gateway on the daemon's shared snapshot, or with no snapshot, keeps its rows", () => {
  const rows = history(120);
  const { root } = instance(rows);
  const shim = useShim(rows);
  const shared = gateway([], { snapshotCache: createBoardSnapshotCache(root, OWNER, REPO) });
  assert.equal(shared.listMergedHeadBranches?.()?.length, 120);
  const asked = shim.calls().length;
  shared.releaseHeldRows?.();
  assert.equal(shared.listMergedHeadBranches?.()?.length, 120);
  assert.equal(shim.calls().length, asked, "nothing was read again");

  process.env.HOME = tmp("no-instance");
  const bare = gateway();
  assert.equal(bare.listMergedHeadBranches?.()?.length, 120);
  const walked = closedCalls(shim, 100);
  bare.releaseHeldRows?.();
  assert.equal(bare.listMergedHeadBranches?.()?.length, 120);
  assert.equal(closedCalls(shim, 100), walked, "no second full walk");
});
