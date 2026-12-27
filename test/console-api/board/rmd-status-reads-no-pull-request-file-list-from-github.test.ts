import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { changedFilesCachePath } from "#src/lib/changed-files-cache.js";
import type { Config } from "#src/lib/config.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { statusCommand } from "#src/lib/report-commands.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const HEAD = "a".repeat(40);
const urlOf = (n: number): string => `https://github.com/example/remudero/pull/${n}`;

function mergedRow(number: number): BoardPrRest {
  return {
    number, url: urlOf(number), state: "MERGED", headRefName: `run-W1-T${number}-1700000000000`, headRefOid: HEAD,
    body: "", autoMergeRequest: null, title: `merged ${number}`, updatedAt: "2026-09-05T00:00:00Z", mergedAt: "2026-09-05T00:00:00Z",
  };
}

/** The same merged pull request as GitHub's own list reports it. */
const restRow = (n: number): object => {
  const { url, headRefName, title, updatedAt, mergedAt } = mergedRow(n);
  return { number: n, html_url: url, state: "closed", merged_at: mergedAt, updated_at: updatedAt, title, body: "", auto_merge: null, head: { ref: headRefName, sha: HEAD } };
};

const taskRow = (n: number): string =>
  [`- id: W1-T${n}`, `  title: task ${n}`, "  repo: remudero", "  type: implement", "  verify: auto", "  depends_on: []", "  status: queued", ""].join("\n");

/** Run the real text status over the real gateway. `gh` is a shim that records each call; it lists the `listed` pull
 *  requests as closed and answers everything else with an empty list. */
async function textStatus(merged: number[], saved: number[], listed: number[] = []): Promise<{ text: string; calls: string[]; creditSaved: boolean }> {
  const root = mkdtempSync(join(tmpdir(), "rmd-status-saved-lists-"));
  const shim = ghShim([{ when: "state=closed", stdout: JSON.stringify(listed.map(restRow)) }, { when: "", stdout: "[]" }], { kind: "status-saved-lists" });
  const oldPath = process.env.PATH;
  try {
    const repo = join(root, "repo");
    mkdirSync(join(repo, "plan"), { recursive: true });
    writeFileSync(join(repo, "plan", "tasks.yaml"), merged.map(taskRow).join(""));
    assert.equal(createBoardSnapshotCache(root, "example", "remudero").commitClosed(merged.map(mergedRow)), true);
    const path = changedFilesCachePath(root, "example", "remudero");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ schema: 1, repository: "example/remudero",
      entries: saved.map((n) => ({ url: urlOf(n), files: ["src/lib/a.ts"], at: 1 })) }));
    process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
    const ledgerPath = join(root, "state", "ledger.ndjson");
    const lines: string[] = [];
    const rc = await statusCommand([], {
      loadConfig: () => ({ root } as Config),
      queryService: () => ({ running: false, pid: null }),
      resolveSupervisorIntervalS: () => undefined,
      ledgerPathFor: () => ledgerPath,
      readLedgerLines: () => [],
      repoRoot: repo,
      resolveOwnerRepo: () => ({ owner: "example", repo: "remudero" }),
      out: (line) => lines.push(line),
    });
    assert.equal(rc, 0);
    return { text: lines.join("\n"), calls: shim.calls(), creditSaved: existsSync(join(root, "state", "merge-credit.json")) };
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
}

const fileCalls = (calls: string[]): string[] => calls.filter((c) => /pulls\/\d+\/files/.test(c));

test("W1-T19304 criterion 1: a saved file list costs no GitHub call", async () => {
  const { text, calls } = await textStatus([901, 902, 903], [901, 902, 903], [901, 902, 903]);
  assert.ok(calls.some((c) => /pulls\?/.test(c)), `the real gateway must have run: ${calls.join(" | ")}`);
  assert.deepEqual(fileCalls(calls), []);
  assert.doesNotMatch(text, /FILE LISTS NOT READ/);
});

test("W1-T19304 criterion 2: a missing file list costs no GitHub call and is counted on the board", async () => {
  const { text, calls } = await textStatus([901, 902, 903], [901]);
  assert.deepEqual(fileCalls(calls), []);
  assert.match(text, /FILE LISTS NOT READ: 2 pull request\(s\)/);
});

test("W1-T19304 criterion 3: the text board starts from the saved snapshot", async () => {
  // GitHub answers every list empty, so only the saved snapshot can say W1-T901 merged.
  const { text } = await textStatus([901], [901]);
  assert.doesNotMatch(text, /W1-T901/);
});

test("W1-T19304 invariant: an unread list saves no credit", async () => {
  const { text, creditSaved } = await textStatus([901], []);
  assert.match(text, /FILE LISTS NOT READ: 1 pull request\(s\)/);
  assert.equal(creditSaved, false);
});
