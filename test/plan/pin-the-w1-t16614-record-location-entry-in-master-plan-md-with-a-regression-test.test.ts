import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * W1-T18431 — MASTER-PLAN.md's `record-location W1-T16614 (W1-T17203)` entry names where the
 * W1-T16614 task record lives (the private ops catalog) and pins that location to one ops commit.
 * Nothing else in this repository records it, so the entry could be folded away or lose its pin
 * with no signal. These tests read the entry and fail when it disappears, is duplicated, or stops
 * linking the pinned shard. They locate the entry by its lead text, never by a line number.
 */

const OPS_REPO = "craigoley/remudero-ops";
const OPS_COMMIT = "88d5ae622282ba6745167eceba81aa3778382966";
const SHARD_PATH =
  "plan/tasks.d/W1-T16614-a-capped-pass-hold-escalates-once-instead-of-re-reviewing-forever.yaml";
const PINNED_URL = `https://github.com/${OPS_REPO}/blob/${OPS_COMMIT}/${SHARD_PATH}`;

function masterPlanLines(): string[] {
  return readFileSync(join(REPO_ROOT, "MASTER-PLAN.md"), "utf8").split("\n");
}

/** Indexes of the top-level bullets whose text begins with `lead`. */
function entryStarts(lines: string[], lead: string): number[] {
  const starts: number[] = [];
  lines.forEach((line, i) => {
    if (line.startsWith(`- ${lead}`)) starts.push(i);
  });
  return starts;
}

/** The whole top-level bullet beginning at `start`: its own line plus every indented
 *  continuation, up to the next top-level bullet, heading or blank line. */
function entryAt(lines: string[], start: number): string {
  const body = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "" || !/^\s/.test(line)) break;
    body.push(line);
  }
  return body.join("\n");
}

/** The single W1-T16614 entry; fails unless exactly one exists. */
function theT16614Entry(): string {
  const lines = masterPlanLines();
  const starts = entryStarts(lines, "record-location W1-T16614 ");
  assert.equal(starts.length, 1, `expected one record-location W1-T16614 entry, found ${starts.length}`);
  return entryAt(lines, starts[0]);
}

/** The markdown link targets inside `text`. */
function linkTargets(text: string): string[] {
  return [...text.matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((m) => m[1]);
}

test("W1-T18431 criterion 1: the W1-T16614 record-location entry exists once with its pinned ops link", () => {
  const lines = masterPlanLines();
  const starts = entryStarts(lines, "record-location W1-T16614 ");
  assert.equal(starts.length, 1, `expected one record-location W1-T16614 entry, found ${starts.length}`);
  assert.ok(lines[starts[0]].startsWith("- record-location W1-T16614 (W1-T17203)."),
    `the entry must still name its locating task W1-T17203: ${lines[starts[0]]}`);

  const banked = lines.indexOf("## Banked queue");
  assert.ok(banked >= 0 && banked < starts[0], "the entry must stay under ## Banked queue");

  const entry = entryAt(lines, starts[0]);
  assert.ok(entry.includes(`\`${OPS_REPO}\``), "the entry must name the ops repository");
  assert.ok(entry.includes(`commit \`${OPS_COMMIT}\``), "the entry must name the pinned ops commit");
  assert.ok(entry.includes("blob `a74354678d7ca59c0cb2fad8432d2b6bb7a3cc2a`"),
    "the entry must keep the blob it read at that commit");
  assert.ok(entry.includes(`[Pinned task record](${PINNED_URL})`),
    "the entry must link the record pinned to the ops commit");
  assert.ok(entry.includes("[Public PR #22358](https://github.com/craigoley/remudero/pull/22358)"),
    "the entry must keep the implementation PR link");
});

test("W1-T18431 criterion 2: the pinned link targets the W1-T16614 shard path in remudero-ops", () => {
  const entry = theT16614Entry();
  assert.ok(entry.includes(`\`${SHARD_PATH}\``), "the entry must name the shard path");

  const opsLinks = linkTargets(entry).filter((href) => href.includes(OPS_REPO));
  assert.equal(opsLinks.length, 1, `expected one ops-catalog link, found ${opsLinks.length}`);

  const url = new URL(opsLinks[0]);
  assert.equal(url.host, "github.com");
  const [owner, repo, kind, ref, ...rest] = url.pathname.slice(1).split("/");
  assert.equal(`${owner}/${repo}`, OPS_REPO);
  assert.equal(kind, "blob");
  assert.equal(ref, OPS_COMMIT, "the link must be pinned to the commit, not a moving branch");
  assert.equal(rest.join("/"), SHARD_PATH);
  assert.ok(rest.at(-1)?.startsWith("W1-T16614-"), "the shard file must carry the W1-T16614 id");
});

test("W1-T18431 criterion 3: the neighbouring W1-T16831 and W1-T14259 record-location entries are still present", () => {
  const lines = masterPlanLines();
  const neighbours: Array<[string, string]> = [
    ["record-location W1-T16831 (W1-T17403):", "c4a296e829c46261b2eacd28c0267bdd910e0905"],
    ["record-location W1-T14259 (W1-T17153):", "86347ccbe257280363f226255127928706f604e5"],
  ];
  for (const [lead, sha] of neighbours) {
    const starts = entryStarts(lines, lead);
    assert.equal(starts.length, 1, `expected one "${lead}" entry, found ${starts.length}`);
    assert.ok(entryAt(lines, starts[0]).includes(sha), `"${lead}" must still name ${sha}`);
  }
});
