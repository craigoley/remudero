import { SyntaxKind } from "typescript/unstable/ast";
import { pureIdentifierRename, repairHunks, scanSourceTokens } from "./gate-gardener.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

type RenamePair = { old: string; next: string };

export const CENSUS_RENAME_DODGE = "census-rename-dodge:";

export function renamePairs(diff: string): RenamePair[] {
  const pairs = new Map<string, RenamePair>();
  for (const { file, removed, added } of repairHunks(diff, (line) => /^\s*(?:\/\/|\/\*|\*)/.test(line) ? "" : line)) {
    if (!file || !/^(src|scripts)\//.test(file) || removed.length === 0 || added.length === 0) continue;
    const unmatched = [...added];
    const replaced = removed.filter((before) => {
      const kept = unmatched.indexOf(before);
      if (kept === -1) return true;
      unmatched.splice(kept, 1);
      return false;
    });
    for (const before of replaced) {
      let pair: RenamePair | undefined;
      const at = unmatched.findIndex((after) => (pair = pureIdentifierRename(before, after)) !== undefined);
      if (!pair) continue;
      unmatched.splice(at, 1);
      pairs.set(`${pair.old}:${pair.next}`, pair);
    }
  }
  return [...pairs.values()];
}

interface RenameDodgeInput {
  pairs: readonly RenamePair[];
  changedPaths: ReadonlySet<string>;
  listReaders(old: string): readonly string[] | Promise<readonly string[]>;
  readFile(path: string): string | Promise<string>;
}

const LITERAL_KINDS = new Set([
  SyntaxKind.RegularExpressionLiteral, SyntaxKind.StringLiteral, SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead, SyntaxKind.TemplateMiddle, SyntaxKind.TemplateTail,
]);

function literalLines(source: string, old: string): number[] {
  const lines = new Set<number>();
  for (const { kind, text, start } of scanSourceTokens(source)) {
    if (!LITERAL_KINDS.has(kind)) continue;
    const offset = text.indexOf(old);
    if (offset !== -1) lines.add(source.slice(0, start + offset).split(/\r\n|[\n\r\u2028\u2029]/).length);
  }
  return [...lines];
}

export async function renameDodgeRefusal({ pairs, changedPaths, readFile, listReaders }: RenameDodgeInput): Promise<string | undefined> {
  const locations = new Map<string, string[]>();
  const refusals: string[] = [];
  for (const { old, next } of pairs) {
    let readers = locations.get(old);
    if (!readers) {
      readers = [];
      for (const path of await listReaders(old)) {
        if (changedPaths.has(path) || !/^(test|scripts)\//.test(path)) continue;
        for (const line of literalLines(await readFile(path), old)) readers.push(`${path}:${line}`);
      }
      locations.set(old, readers);
    }
    if (readers.length > 0) refusals.push(`${old} → ${next} leaves an unchanged reader at ${readers.join(", ")}`);
  }
  return refusals.length === 0 ? undefined : `${CENSUS_RENAME_DODGE} ${refusals.join("; ")}`;
}

export async function readRenameDodgeRound(worktree: string, base: string, head?: "HEAD"): Promise<RenameDodgeInput | undefined> {
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
  const revision = head === undefined ? [base] : [base, head];
  const pairs = renamePairs(await git(["diff", "--color=never", "--src-prefix=a/", "--dst-prefix=b/", ...revision, "--", "src/", "scripts/"]));
  if (pairs.length === 0) return undefined;
  const changedPaths = new Set((await git(["diff", "--name-only", "--no-renames", "-z", ...revision, "--", "test/", "scripts/"])).split("\0"));
  return {
    pairs,
    changedPaths,
    async listReaders(old) {
      try {
        const matches = await git(["grep", "-F", "-l", "-I", "-z", "-e", old, ...(head ? [head] : []), "--", "test/", "scripts/"]);
        return matches.split("\0").filter(Boolean).map((path) => head ? path.slice(head.length + 1) : path);
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) return [];
        throw error;
      }
    },
    readFile: (path) => git(["show", `${base}:${path}`]),
  };
}
