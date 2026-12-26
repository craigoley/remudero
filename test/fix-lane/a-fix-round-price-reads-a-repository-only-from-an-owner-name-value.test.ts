import assert from "node:assert/strict";
import { test } from "node:test";
import { laneCosts } from "#src/lib/fix-round-economics.js";

const build = (run_id: string, repo: string, task_id = "W1-T1") => ({ step: "run.start", run_id, task_id, repo });
const credit = (repo: string) => ({ step: "verdict.merged", task_id: "W1-T1", pr_url: `https://github.com/${repo}/pull/1` });

test("W1-T17942 criterion 1: a folder path or URL ending in the repository's name leaves the build merge rate unchanged", () => {
  const rows = [build("a", "remudero"), build("b", "remudero", "W1-T2"), credit("acme/remudero")];
  assert.equal(laneCosts(rows).buildMergeRate, 0.5);
  for (const repo of [
    "/home/node/repos/remudero", "repos/acme/remudero", "./remudero", "../remudero", "acme//remudero",
    "https://github.com/acme/remudero", "git@github.com:acme/remudero",
  ]) {
    assert.equal(laneCosts([...rows, { step: "daemon.start", repo }]).buildMergeRate, 0.5, repo);
  }
});

test("W1-T17942 criterion 2: two owner/name repositories sharing a name credit no merge to a bare-name build", () => {
  const rows = [build("a", "remudero"), credit("acme/remudero")];
  assert.equal(laneCosts(rows).buildMergeRate, 1);
  assert.equal(laneCosts([...rows, { step: "daemon.start", repo: "other/remudero" }]).buildMergeRate, 0);
});
