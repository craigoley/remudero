import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { completeCutBaseFiles, LOCAL_BASE_DELTA_STEP } from "#src/lib/local-base-delta.js";
import { defaultMergeProbeGit, type MergeProbeGit } from "#src/lib/merge-probe.js";
import { distanceRefreshCause, type BaseChangedFiles } from "#src/lib/plan-pr-merge-safety.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function write(dir: string, rel: string, content: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), content);
}

/** An origin whose main changed 312 paths since PR 7's merge base, the PR's own file among those past GitHub's 300. */
function fixture() {
  const origin = gitRepo({ bare: true, kind: "base-delta-origin" });
  const author = gitRepo({ seedCommit: false, kind: "base-delta-author" });
  write(author.dir, "src/pr.ts", "export const pr = 1;\n");
  write(author.dir, "src/old-name.ts", "export const moved = 1;\n");
  author.git("add", "-A");
  author.git("commit", "--quiet", "-m", "base");
  author.addRemote("origin", origin.dir);
  author.git("push", "--quiet", "origin", "main");
  author.git("checkout", "--quiet", "-b", "pr");
  write(author.dir, "src/pr.ts", "export const pr = 2;\n");
  author.git("commit", "--quiet", "-am", "pr change");
  const headSha = author.git("rev-parse", "HEAD");
  author.git("push", "--quiet", "origin", "HEAD:refs/pull/7/head");
  author.git("checkout", "--quiet", "main");
  for (let i = 0; i < 309; i++) write(author.dir, `gen/f${String(i).padStart(3, "0")}.ts`, `export const n = ${i};\n`);
  write(author.dir, "src/pr.ts", "export const pr = 3;\n");
  renameSync(join(author.dir, "src/old-name.ts"), join(author.dir, "src/new-name.ts"));
  author.git("add", "-A");
  author.git("commit", "--quiet", "-m", "main moves 312 paths");
  author.git("push", "--quiet", "origin", "main");
  const mainSha = author.git("rev-parse", "HEAD");
  // The daemon's checkout: a clone copies no refs/pull/*, so it lacks the PR head until it fetches one.
  const checkout = gitRepo({ cloneFrom: origin.dir, kind: "base-delta-checkout" });
  assert.notEqual(checkout.git("cat-file", "-t", mainSha), "");
  const cut: BaseChangedFiles = { files: Array.from({ length: 300 }, (_, i) => `gen/f${String(i).padStart(3, "0")}.ts`), truncated: true };
  return { checkout, headSha, mainSha, cut };
}

test("W1-T15390 criterion 1: a compare list cut at 300 files is replaced by local git's whole list", async () => {
  const { checkout, headSha, mainSha, cut } = fixture();
  const baseFiles = new Map<number, BaseChangedFiles>([[7, cut]]);
  assert.equal(distanceRefreshCause(1, ["src/pr.ts"], baseFiles.get(7), Infinity).reason, "distance-unknown");
  const rows: Array<Record<string, unknown>> = [];
  // The real default runner, against a real checkout: it must fetch the PR head and main itself.
  const replaced = await completeCutBaseFiles([{ prNumber: 7, headSha }], baseFiles, defaultMergeProbeGit(checkout.dir),
    (step, extra) => rows.push({ step, ...extra }));
  assert.equal(replaced, 1);
  const whole = baseFiles.get(7)!;
  assert.equal(whole.truncated, false);
  assert.equal(whole.files.length, 312);
  for (const path of ["src/pr.ts", "src/old-name.ts", "src/new-name.ts", "gen/f308.ts"]) assert.ok(whole.files.includes(path), path);
  assert.deepEqual(distanceRefreshCause(1, ["src/pr.ts"], whole, Infinity), { reason: "distance-overlap", files: ["src/pr.ts"] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.step, LOCAL_BASE_DELTA_STEP);
  assert.equal(rows[0]!.outcome, "read");
  assert.equal(rows[0]!.main_sha, mainSha);
  assert.equal(rows[0]!.files, 312);
  // A known main is used as given: the light pass names the tip it compared against.
  const again = new Map<number, BaseChangedFiles>([[7, cut]]);
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha }], again, defaultMergeProbeGit(checkout.dir), () => {}, mainSha), 1);
  assert.equal(again.get(7)!.files.length, 312);
});

test("W1-T15390 criterion 2: an unread local delta keeps the cut list, and a whole list is never re-read", async () => {
  const { checkout, mainSha, cut } = fixture();
  // A whole list, or no entry at all, makes no git call.
  const calls: string[][] = [];
  const counting: MergeProbeGit = (args) => { calls.push([...args]); return { status: 1, stdout: "" }; };
  const whole: BaseChangedFiles = { files: ["src/a.ts"], truncated: false };
  const untouched = new Map<number, BaseChangedFiles>([[1, whole]]);
  assert.equal(await completeCutBaseFiles([{ prNumber: 1, headSha: mainSha }, { prNumber: 2, headSha: mainSha }], untouched, counting, () => {}), 0);
  assert.deepEqual(calls, []);
  assert.equal(untouched.get(1), whole);
  assert.equal(untouched.has(2), false);
  // A head the checkout cannot fetch stays cut, so the sweep keeps today's distance-unknown refresh.
  const rows: Array<Record<string, unknown>> = [];
  const missing = new Map<number, BaseChangedFiles>([[7, cut]]);
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha: "0".repeat(40) }], missing,
    defaultMergeProbeGit(checkout.dir), (step, extra) => rows.push({ step, ...extra })), 0);
  assert.equal(missing.get(7), cut);
  assert.equal(distanceRefreshCause(1, ["src/pr.ts"], missing.get(7), Infinity).reason, "distance-unknown");
  assert.equal(rows[0]!.outcome, "unread");
  assert.match(String(rows[0]!.reason), /head is not in the checkout/);
  // A failed main fetch, a main sha the checkout lacks, and a runner that throws all keep the cut list.
  const failing = new Map<number, BaseChangedFiles>([[7, cut]]);
  const failRows: Array<Record<string, unknown>> = [];
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha: mainSha }], failing, counting, (s, e) => failRows.push({ s, ...e })), 0);
  assert.equal(failRows[0]!.reason, "fetching main failed");
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha: mainSha }], failing,
    (args) => ({ status: args[0] === "fetch" ? 0 : 1, stdout: "" }), (s, e) => failRows.push({ s, ...e }), "f".repeat(40)), 0);
  assert.match(String(failRows[1]!.reason), /is not in the checkout after a fetch/);
  // A merge base or a diff that fails after both commits resolve also keeps the cut list.
  const failingAt = (verb: string): MergeProbeGit => (args) =>
    args[0] === verb ? { status: 1, stdout: "" } : { status: 0, stdout: args[0] === "merge-base" ? `${"a".repeat(40)}\n` : "" };
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha: mainSha }], failing, failingAt("merge-base"),
    (s, e) => failRows.push({ s, ...e }), mainSha), 0);
  assert.equal(failRows.at(-1)!.reason, "the merge base did not resolve");
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha: mainSha }], failing, failingAt("diff"),
    (s, e) => failRows.push({ s, ...e }), mainSha), 0);
  assert.equal(failRows.at(-1)!.reason, "the diff did not list");
  assert.equal(failing.get(7), cut);
  const throwing: MergeProbeGit = () => { throw new Error("spawn EAGAIN"); };
  assert.equal(await completeCutBaseFiles([{ prNumber: 7, headSha: mainSha }], failing, throwing, (s, e) => failRows.push({ s, ...e })), 0);
  assert.match(String(failRows.at(-1)!.reason), /git threw: Error: spawn EAGAIN/);
  assert.equal(failing.get(7), cut);
});
