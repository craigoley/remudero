/**
 * W1-T19737: which words of a rare reason an answer may print. A reason is mostly a message written in this public repository with a
 * detail filled in, so a run of {@link PUBLIC_RUN} words that also stands in the code gives nothing away; the detail stays out.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Words in a row that must stand in the code. Three let common English through; four are rarely an accident. */
export const PUBLIC_RUN = 4;
/** What stands for the words that are left out. */
const GAP = "…";
const WORDS = /[A-Za-z]+(?:'[A-Za-z]+)?/g;
const runAt = (said: readonly string[], i: number): string => `${said[i]} ${said[i + 1]} ${said[i + 2]} ${said[i + 3]}`.toLowerCase();
/** Comments are prose and hold more common English than messages do, so only the other lines count. */
const COMMENT_LINE = /^[ \t]*(?:\/\/|\/?\*).*$/gm;

/** A code of one word, such as no-manifest, and where the code writes one between quotes. */
const CODE = /^[A-Za-z][A-Za-z0-9]*(?:[-_.:][A-Za-z0-9]+)*$/;
const QUOTED_CODE = /(?<=["'`])[A-Za-z][A-Za-z0-9_.:-]*(?=["'`])/g;

/**
 * Each of `texts` with only the words that stand, {@link PUBLIC_RUN} or more in a row, in one TypeScript file under `dir`.
 * A text that is one word prints when the code holds it between quotes. A text with none is absent from the answer. It reads one file at a time and keeps none.
 */
export function publicWords(texts: readonly string[], dir: string): Map<string, string> {
  const wanted = new Set<string>();
  const firsts = new Set<string>();
  // A placeholder such as <n> stands where a value was, so no run reaches across one.
  const parts = texts.map((text) => text.split(/(<[a-z]+>)/).map((part) => part.match(WORDS) ?? []));
  for (const said of parts.flat()) for (let i = 0; i + PUBLIC_RUN <= said.length; i++) {
    wanted.add(runAt(said, i));
    firsts.add(said[i]!.toLowerCase());
  }
  const found = new Set<string>();
  const codes = new Set(texts.filter((text) => CODE.test(text)));
  const shown = new Map<string, string>();
  if (wanted.size + codes.size > 0) for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!name.endsWith(".ts")) continue;
    const source = readFileSync(join(dir, name), "utf8").replace(COMMENT_LINE, "");
    if (codes.size > 0) for (const code of source.match(QUOTED_CODE) ?? []) if (codes.has(code)) shown.set(code, code);
    const said = source.match(WORDS) ?? [];
    for (let i = 0; i + PUBLIC_RUN <= said.length; i++) {
      if (!firsts.has(said[i]!) && !firsts.has(said[i]!.toLowerCase())) continue;
      const run = runAt(said, i);
      if (wanted.has(run)) found.add(run);
    }
  }
  texts.forEach((text, at) => {
    if (shown.has(text)) return;
    const out: string[] = [];
    for (const said of parts[at]!) {
      const keep = said.map((_, i) => Array.from({ length: PUBLIC_RUN }, (__, back) => i - back)
        .some((start) => start >= 0 && start + PUBLIC_RUN <= said.length && found.has(runAt(said, start))));
      said.forEach((word, i) => { if (keep[i]) out.push(word); else if (out.at(-1) !== GAP) out.push(GAP); });
      if (out.at(-1) !== GAP) out.push(GAP);
    }
    while (out[0] === GAP) out.shift();
    while (out.at(-1) === GAP) out.pop();
    if (out.length > 0) shown.set(text, out.join(" "));
  });
  return shown;
}
