/**
 * W1-T18376: `rmd approve --each <id> <id> …` files what it can in one pull request, and settles every id on its own.
 *
 * A named batch files all or nothing: one draft that can't be filed throws before the push, and the others are not
 * filed either. A person who typed the ids can drop the bad one. The fleet's own lane can't, so here the drafts a failed
 * run names as refused are settled, and the rest run again together. A run that fails before anything is pushed and
 * names no draft is tried again in two halves, down to one id, whose own approve then records why.
 */

export interface ApproveEachPorts {
  /** One `rmd approve` over these ids. `pushed` says a branch reached GitHub, so trying again could file an id twice. */
  approve: (ids: readonly string[]) => Promise<{ code: number; pushed: boolean }>;
  /** Which of these ids have a recorded answer already: approved, or refused. */
  settled: (ids: readonly string[]) => ReadonlySet<string>;
  note: (step: string, extra: Record<string, unknown>) => void;
}

/** This many ids failing alone, with nothing filed, is a fault outside the drafts: the rest wait for the lane's next pass. */
const LONE_FAILURES_BEFORE_STOPPING = 3;

/** 0 when every id was settled by a run that succeeded; otherwise the last code that was not 0. */
export async function approveEach(ids: readonly string[], ports: ApproveEachPorts): Promise<number> {
  const waiting: string[][] = [[...new Set(ids)]];
  let worst = 0, filed = false, loneFailures = 0;
  while (waiting.length > 0) {
    const group = waiting.shift()!;
    if (group.length === 0) continue;
    const { code, pushed } = await ports.approve(group);
    if (pushed || code === 0) filed = true;
    if (code === 0) continue;
    worst = code;
    if (pushed) continue;
    if (group.length === 1) {
      loneFailures += 1;
      if (filed || loneFailures < LONE_FAILURES_BEFORE_STOPPING || waiting.length === 0) continue;
      ports.note("approve.each_stopped", { lone_failures: loneFailures, left: waiting.flat().length });
      break;
    }
    const done = ports.settled(group);
    const left = group.filter((id) => !done.has(id));
    // An id that is settled is out of the way, so the rest get one more run together before they are halved.
    const half = Math.ceil(left.length / 2);
    const next = left.length < group.length ? [left] : [left.slice(0, half), left.slice(half)];
    if (left.length > 0) ports.note("approve.each_split", { ids: group.length, settled: group.length - left.length, groups: next.length });
    waiting.unshift(...next);
  }
  return worst;
}
