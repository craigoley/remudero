import assert from "node:assert/strict";
import { test } from "node:test";

import { ciFrictionLadder, type CiFrictionRound } from "#src/lib/ci-friction-gardener.js";
import type { CiFrictionRemedyTask, OwnerSearch } from "#src/lib/ci-friction-remedy.js";

// W1-T17720: a page closes once its cause has stayed outside the eight costliest, but the ladder walked past eight
// settled causes and paged the first cause below them that needed a person. So a released page came straight back:
// gate-fix was released at 17:48Z on 2026-12-21 and paged again at 18:53Z, at rank 38.

const NOW = Date.parse("2026-12-21T18:53:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LADDER_DEPTH = 8;

/** Code names every cause except the ones called `mystery-*`. */
const SEARCH: OwnerSearch = {
  filesContaining: (term) => (term.includes("mystery") ? [] : [{ file: "src/lib/sweep.ts", hits: 2 }]),
  fileExists: () => true,
};

function cause(key: string) {
  const [kind, ...rest] = key.split(":");
  return { kind: kind as "check", name: rest.join(":") };
}

const round = (key: string, at: number): CiFrictionRound =>
  ({ pr: 1, cause: cause(key), minutes: 5, at: new Date(at).toISOString(), detail: "r" });

const openTask = (id: number, key: string): CiFrictionRemedyTask =>
  ({ id: `W1-T${id}`, origin: `ci-friction:${key}`, status: "queued", retired: false, files: ["src/lib/sweep.ts"] });

/** `settled` causes with an open remedy each, then `rest`, costliest first. */
function walk(settled: number, rest: string[], extra: { tasks?: CiFrictionRemedyTask[]; rounds?: CiFrictionRound[] } = {}) {
  const above = Array.from({ length: settled }, (_, i) => `check:settled-${i}`);
  const keys = [...above, ...rest];
  return ciFrictionLadder({
    priced: keys.map((key, i) => ({ cause: cause(key), minutes: 1_000 - i, rounds: 3, prs: 2 })),
    rounds: extra.rounds ?? [],
    tasks: [...above.map((key, i) => openTask(i + 1, key)), ...(extra.tasks ?? [])],
    receipts: new Set(),
    escalated: new Set(),
    ownerSearch: SEARCH,
    nowMs: NOW,
  });
}

/** A cause whose second and last remedy merged four days ago and changed nothing, so its rungs are used up. */
function usedUp(key: string) {
  const merged = NOW - 4 * DAY;
  const rounds = [-1, 1].flatMap((side) => Array.from({ length: 200 }, (_, i) =>
    round(i % 4 === 0 ? key : "check:other", side < 0 ? merged - 4 * DAY + i * 0.48 * HOUR : merged + i * 0.48 * HOUR)));
  const tasks: CiFrictionRemedyTask[] = [
    { ...openTask(90, key), origin: `ci-friction:${key}#r2`, status: "merged", mergedAt: new Date(merged).toISOString() },
  ];
  return { rounds, tasks };
}

const PAGES_A_PERSON: Array<[string, string, ReturnType<typeof usedUp> | undefined]> = [
  ["no code owns it", "check:ci-log:mystery-gate", undefined],
  ["its remedy rungs are used up", "check:stubborn", usedUp("check:stubborn")],
  ["it is a repeated hand fix", "hand_fix:src/lib/sweep.ts", undefined],
];

for (const [why, key, evidence] of PAGES_A_PERSON) {
  test(`W1-T17720 a cause below the ladder that needs a person is passed over: ${why}`, () => {
    const { next, ladder } = walk(LADDER_DEPTH, [key], evidence);
    assert.equal(next, undefined);
    assert.equal(ladder.length, LADDER_DEPTH);
    assert.ok(ladder.every((line) => line.state === "in_progress"), "the eight causes above it are all settled");
  });

  test(`W1-T17720 a draftable cause below a passed-over one is still drafted: ${why}`, () => {
    const { next } = walk(LADDER_DEPTH, [key, "check:owned"], evidence);
    assert.equal(next?.origin, "ci-friction:check:owned");
    assert.equal(next?.decision.kind, "draft");
  });

  test(`W1-T17720 a cause inside the ladder still opens its page: ${why}`, () => {
    // One settled cause fewer puts the same cause at the ladder's last rank.
    const { next, ladder } = walk(LADDER_DEPTH - 1, [key, "check:owned"], evidence);
    assert.equal(next?.price.cause.name, cause(key).name);
    assert.equal(next?.decision.kind, "escalate");
    assert.equal(ladder.at(-1)?.state, "escalate");
  });
}
