/** Runs one piece of work at a time, in the order the pieces were asked for. */
export type TurnLine = <T>(work: () => Promise<T>) => Promise<T>;

/** A line of turns: each piece of work starts when the one before it has settled, whether that one succeeded or failed.
 *  A caller with a long list asks for one turn per item, so another caller's short list gets its turns in between. */
export function createTurnLine(): TurnLine {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const turn = last.then(work);
    // The caller receives the rejection from `turn`; the line only waits for it to be over.
    last = turn.then(() => {}, () => {});
    return turn;
  };
}
