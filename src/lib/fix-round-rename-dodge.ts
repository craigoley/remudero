import { createScanner, SyntaxKind } from "typescript/unstable/ast";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

type RenamePair = { old: string; next: string };

const STRING_LITERAL = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const SOURCE_TOKEN = new RegExp(`${STRING_LITERAL.source}|//[^\\n]*|/\\*[\\s\\S]*?\\*/|[A-Za-z_$][\\w$]*|\\s+|[^\\w\\s]`, "g");
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function codeOf(line: string): string {
  if (/^\s*(?:\/\/|\/\*|\*)/.test(line)) return "";
  return (line.match(SOURCE_TOKEN) ?? []).filter((token) => !token.startsWith("//") && !token.startsWith("/*"))
    .map((token) => /^\s+$/.test(token) ? " " : token).join("").trim();
}

function repairHunks(repairDiff: string): Array<{ file?: string; removed: string[]; added: string[] }> {
  const hunks: Array<{ file?: string; removed: string[]; added: string[] }> = [];
  let file: string | undefined, hunk: (typeof hunks)[number] | undefined;
  for (const line of repairDiff.split("\n")) {
    const header = /^diff --git a\/\S+ b\/(\S+)/.exec(line);
    if (line.startsWith("diff --git ") || line.startsWith("@@")) {
      if (!line.startsWith("@@")) file = header?.[1];
      hunk = undefined;
      continue;
    }
    const destination = /^\+\+\+ \"?b\/(.+?)\"?(?:\t.*)?$/.exec(line);
    if (!hunk && destination) file = destination[1];
    if (line.startsWith("---") || line.startsWith("+++") || !/^[-+]/.test(line)) continue;
    const code = codeOf(line.slice(1));
    if (!code) continue;
    if (!hunk) hunks.push(hunk = { file, removed: [], added: [] });
    (line.startsWith("-") ? hunk.removed : hunk.added).push(code);
  }
  return hunks;
}

function* scanSourceTokens(source: string): Generator<{ kind: SyntaxKind; text: string; start: number }> {
  const scanner = createScanner(true, undefined, source);
  const templateBraces: number[] = [];
  let previous = "=", lastEnd = -1;
  for (let kind = scanner.scan(); kind !== SyntaxKind.EndOfFile; kind = scanner.scan()) {
    if ((kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
        /^(?:=|=>|\(|\[|\{|,|:|;|\?|return|case|throw|yield|!|&&|\|\||\?\?)$/.test(previous)) {
      kind = scanner.reScanSlashToken();
    }
    if (kind === SyntaxKind.PrivateIdentifier && scanner.getTokenEnd() === scanner.getTokenStart()) kind = scanner.reScanHashToken();
    if (kind === SyntaxKind.TemplateHead) templateBraces.push(0);
    else if (templateBraces.length > 0 && kind === SyntaxKind.OpenBraceToken) templateBraces[templateBraces.length - 1]++;
    else if (templateBraces.length > 0 && kind === SyntaxKind.CloseBraceToken) {
      if (templateBraces[templateBraces.length - 1] === 0) {
        kind = scanner.reScanTemplateToken(false);
        if (kind === SyntaxKind.TemplateTail) templateBraces.pop();
      } else templateBraces[templateBraces.length - 1]--;
    }
    if (scanner.getTokenEnd() <= lastEnd) return;
    lastEnd = scanner.getTokenEnd();
    previous = scanner.getTokenText();
    yield { kind, text: previous, start: scanner.getTokenStart() };
  }
}

/** One identifier replacement, shared with gate-gardener's classifier. */
export function pureIdentifierRename(before: string, after: string, allowRepeated = false): RenamePair | undefined {
  const tokenize = (line: string) => allowRepeated
    ? (line.match(SOURCE_TOKEN) ?? []).map((text) => ({ text, identifier: IDENTIFIER.test(text) }))
    : Array.from(scanSourceTokens(line), ({ kind, text }) => ({ text, identifier: kind === SyntaxKind.Identifier }));
  const oldTokens = tokenize(before), newTokens = tokenize(after);
  if (oldTokens.length !== newTokens.length) return undefined;
  const changed = oldTokens.flatMap((old, i) => old.text === newTokens[i]!.text ? [] : [{ old, next: newTokens[i]! }]);
  const first = changed[0];
  if (first && (allowRepeated || changed.length === 1) && first.old.identifier && first.next.identifier &&
      changed.every(({ old, next }) => old.text === first.old.text && next.text === first.next.text)) {
    return { old: first.old.text, next: first.next.text };
  }
  return undefined;
}

export const CENSUS_RENAME_DODGE = "census-rename-dodge:";

export function renamePairs(diff: string): RenamePair[] {
  const pairs = new Map<string, RenamePair>();
  for (const { file, removed, added } of repairHunks(diff)) {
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
  // `roundStartSha` is captured from `rev-parse HEAD` in production. Some older rung fixtures
  // supply symbolic labels (for example `head-a`) instead; they cannot name a tree to diff.
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
  const revision = head === undefined ? [base] : [base, head];
  let diff: string;
  try {
    diff = await git(["diff", "--color=never", "--src-prefix=a/", "--dst-prefix=b/", ...revision, "--", "src/", "scripts/"]);
  } catch (error) {
    // A worktree that became unreadable during a worker run is handled by the existing scope and
    // push guards. This check has no tree to inspect in that case.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
  const pairs = renamePairs(diff);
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
