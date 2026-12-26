import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { parseWhitelistedProof } from "#src/lib/review.js";
import { generateSandboxTask, renderGeneratedSubjectTask } from "#src/lib/wipe-test.js";

const repo = "craigoley/remudero-sandbox";

test("a generated subject carries one grep proof naming its own marker", () => {
  const record = renderGeneratedSubjectTask({ id: "wt-sbx-7", files: ["docs/ci.md", "docs/other.md"] }, repo);
  const task = loadPlanFromYaml(record, "generated subject").byId.get("wt-sbx-7");
  assert.ok(task);
  const proof = "grep: wipe-test-subject wt-sbx-7\\> in docs/ci.md";
  assert.deepEqual(task.acceptance?.map((criterion) => criterion.proof), [proof]);
  assert.ok(record.split("\n").includes(`      proof: ${JSON.stringify(proof)}`));
});

test("two generated subjects never share a requested-change marker", (t) => {
  const path = "subject.md";
  const shard = "ci.yaml";
  const index = { files: { [shard]: { entries: ["fixture"], globs: [path] } }, bySubsystem: {} };
  const cwd = mkdtempSync(join(tmpdir(), "rmd-wipe-test-proof-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const proofs = [1, 10].map((seq) => {
    const subject = generateSandboxTask(index, [shard], seq);
    const task = loadPlanFromYaml(renderGeneratedSubjectTask(subject, repo), "generated subject").byId.get(subject.id);
    const proof = task?.acceptance?.[0]?.proof;
    assert.ok(proof);
    const executable = parseWhitelistedProof(proof);
    assert.ok(executable?.kind === "grep");
    return executable;
  });
  const statuses = () => proofs.map(({ command, args }) => spawnSync(command, args, { cwd }).status);
  writeFileSync(join(cwd, path), "Original content\n");
  assert.deepEqual(statuses(), [1, 1]);
  writeFileSync(join(cwd, path), "<!-- wipe-test-subject wt-sbx-10 -->\n", { flag: "a" });
  assert.deepEqual(statuses(), [1, 0]);
  writeFileSync(join(cwd, path), "wipe-test-subject wt-sbx-1\n", { flag: "a" });
  assert.deepEqual(statuses(), [0, 0]);
});

test("a generated subject with no literal file is refused", () => {
  for (const files of [undefined, [], ["docs/*.md"], ["docs/ci.md", "docs/*.md"]]) {
    assert.throws(() => renderGeneratedSubjectTask({ id: "wt-sbx-7", files }, repo), /literal file/);
  }
});

test("a rendered generated subject loads with its acceptance intact", () => {
  const subject = { id: "wt-sbx-7", files: ["docs/ci.md"] };
  const task = loadPlanFromYaml(renderGeneratedSubjectTask(subject, repo), "generated subject").byId.get(subject.id);
  assert.ok(task);
  assert.equal(task.repo, repo);
  assert.deepEqual(task.files, subject.files);
  assert.match(task.design ?? "", /Append one line containing `wipe-test-subject wt-sbx-7` to `docs\/ci\.md`/);
  assert.match(task.design ?? "", /Create the file if it does not exist/);
  assert.deepEqual(task.acceptance, [{
    claim: "docs/ci.md gains one line containing wipe-test-subject wt-sbx-7.",
    proof: "grep: wipe-test-subject wt-sbx-7\\> in docs/ci.md",
  }]);
});
