/**
 * src/lib/review-lane-children.ts — W1-T18465: which processes a review running inside the daemon started itself.
 *
 * The memory.high check charges a running review its learned peak less the memory its own processes already hold,
 * because the daemon cgroup's working set counts that memory too. A review in a run child has one process to read. A
 * review inside the daemon has none, so its reviewer and its proofs were counted twice. The lane that admits such a
 * review runs it under {@link runWithReviewLaneChildren}, and each process the review starts is noted there until it
 * exits. Only noted processes are ever subtracted; one nobody noted leaves the whole charge standing.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const laneChildren = new AsyncLocalStorage<Set<number>>();

/** Run one review so that the processes it starts are noted in `pids`. */
export function runWithReviewLaneChildren<T>(pids: Set<number>, review: () => T): T {
  return laneChildren.run(pids, review);
}

/** Note a process the current review started, until it exits, so a reused pid is never read as the review's. Outside a
 *  review lane, or for a process that never started, it does nothing. */
export function noteReviewLaneChild(pid: number | undefined, child: { once(event: "exit", listener: () => void): unknown }): void {
  const pids = laneChildren.getStore();
  if (pids === undefined || pid === undefined) return;
  pids.add(pid);
  child.once("exit", () => pids.delete(pid));
}
