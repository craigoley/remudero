/**
 * W1-T17686: projectPlan's open-sibling check asked every open PR's changed files once per task, so one board pass
 * asked tasks x open PRs times — 169,280 calls for 2,800 tasks and 40 open PRs, each a cross-thread round trip in
 * serve's board worker. The answer belongs to the PR: a projection now asks each url once and observes the same.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projectPlan, type GitHub, type PrRef } from "#src/lib/status.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const TASKS = 30;
const OPEN = 6;
const task = (i: number): Task =>
  ({ id: `W1-T${900 + i}`, title: `t${i}`, repo: "remudero", type: "implement", verify: "auto", depends_on: [], status: "queued",
    files: [`src/lib/f${i}.ts`] }) as unknown as Task;
const open: PrRef[] = Array.from({ length: OPEN }, (_, j) => ({
  number: 5000 + j, url: `https://github.com/o/r/pull/${5000 + j}`, state: "OPEN", title: `fix ${j}`, headRefName: `fix/b${j}`,
}));
// PR j touches task (j * 5)'s file, so exactly OPEN tasks carry a sibling build.
const files = (url: string): string[] => [`src/lib/f${(Number(url.split("/").pop()) - 5000) * 5}.ts`];

function project(): { asked: Map<string, number>; siblings: Record<string, number | undefined> } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}sib-once-`));
  try {
    const asked = new Map<string, number>();
    const github = {
      prByRef: () => null,
      findMergedByTrailer: () => null,
      headRefName: (u: string) => open.find((p) => p.url === u)?.headRefName,
      prBody: () => "",
      listOpenHeadBranches: () => open,
      listMergedHeadBranches: () => [],
      changedFiles(u: string) { asked.set(u, (asked.get(u) ?? 0) + 1); return files(u); },
    } as unknown as GitHub;
    const plan = { tasks: Array.from({ length: TASKS }, (_, i) => task(i)) } as unknown as Plan;
    const byId = projectPlan(plan, { ledgerPath: writeLedger([], { dir: join(root, "state") }).path, github });
    const siblings: Record<string, number | undefined> = {};
    for (const [id, p] of byId) siblings[id] = p.openSiblingBuild?.prNumber;
    return { asked, siblings };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T17686 criterion 1: a projection asks each open PR's changed files once, not once per task", () => {
  const { asked } = project();
  assert.equal(asked.size, OPEN, "every open PR was asked");
  for (const [url, n] of asked) assert.equal(n, 1, `${url} asked ${n} times`);
});

test("W1-T17686 criterion 2: every task's open-sibling observation is the one its own files give", () => {
  const { siblings } = project();
  const expected: Record<string, number | undefined> = {};
  for (let i = 0; i < TASKS; i++) expected[`W1-T${900 + i}`] = i % 5 === 0 && i / 5 < OPEN ? 5000 + i / 5 : undefined;
  assert.deepEqual(siblings, expected);
});
