import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { buildInboxDraftWorkerArgs } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("the inbox draft worker receives the cap derived from recorded clean drafts", () => {
  const mount = loadMounts(mountsPath(REPO_ROOT)).synthesis.inbox_draft;
  const worker = buildInboxDraftWorkerArgs({
    cwd: REPO_ROOT,
    mount,
    settingsFile: "unused.json",
    prompt: "Draft a task.",
    config: { root: REPO_ROOT } as Parameters<typeof buildInboxDraftWorkerArgs>[0]["config"],
    disallowedTools: [],
    maxBudgetUsd: 1,
    tools: [],
  });
  assert.equal(worker.maxTurns, 54);
});
