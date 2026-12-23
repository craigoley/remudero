// The declared test most like a title that no file holds, for an author whose proof names a test that does not exist
// (W1-T18474). Used by the two prechecks a push runs; the reviewer only says that the title is absent.
import { spawnSync } from "node:child_process";

const words = (text) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

/** The declared title that shares the most words with `wanted`; `undefined` when none shares at least half. `lines` are
 *  source lines that declare tests. */
export function closestTestTitle(lines, wanted) {
  const asked = words(wanted);
  let best;
  for (const line of lines) {
    const title = /\b(?:test|it)(?:\.\w+)*\(\s*(["'`])((?:\\.|(?!\1).)+)\1/.exec(line)?.[2];
    if (title === undefined) continue;
    const have = words(title);
    const shared = [...asked].filter((word) => have.has(word)).length;
    const score = shared / Math.max(1, asked.size + have.size - shared);
    if (score >= 0.5 && score > (best?.score ?? 0)) best = { title, score };
  }
  return best?.title;
}

/** `refusals` with the closest real title added to each one whose own title is in no file under `tree`'s test/. */
export function withClosestTitle(refusals, tree) {
  if (!refusals.some((refusal) => refusal.absentTitle !== undefined)) return refusals;
  const args = ["-rhE", "--include=*.test.ts", "--exclude-dir=mutants-*", "--", "(test|it)(\\.[a-z]+)*\\([\"'`]", "test"];
  const lines = (spawnSync("grep", args, { cwd: tree, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "").split("\n");
  return refusals.map((refusal) => {
    const closest = refusal.absentTitle === undefined ? undefined : closestTestTitle(lines, refusal.absentTitle);
    return closest === undefined ? refusal : { ...refusal, why: `${refusal.why}; the closest test there is "${closest}"` };
  });
}
