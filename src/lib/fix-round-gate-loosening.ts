import { stripTypeScriptTypes } from "node:module";
import { parse, type AnyNode } from "acorn";
import { ghJsonAsync } from "./github-transport.js";
import { classifyInstrumentChange, INSTRUMENT_SURFACE } from "./review.js";
import { isSelfServeBaseline, type SelfServeRoundOutcome } from "./baseline-self-serve.js";
import { tokensEqualWithoutComments } from "./self-sync.js";
import { isVerbRegistrationPath, ownVerbRegistrationPaths, withPrAddedVerbs, type RegistrationChange } from "./sweep.js";

export type PrConversation = { body: string; instructions: string[] } | { unreadable: string };
export type GateRefusal = { reason: string; files: string[]; detail: string; keys?: string[]; error?: string };
const instruments = new RegExp(INSTRUMENT_SURFACE.join("|"));
const exemptionName = /exempt|allow_?list|record_?only|baseline/i;
const gatePath = (path: string) => instruments.test(path) ||
  /(?:^|\/)(?:osv-scanner\.toml|\.semgrepignore|\.gitleaksignore|\.trivyignore)$/.test(path) ||
  path.startsWith(".github/semgrep/");
const censusMapPath = (path: string) => /^(?:test|scripts)\/.+\.[cm]?[jt]sx?$/.test(path);
/** Every path {@link gateLooseningRefusal} judges: a gate path, or a test/script file whose census map keys it reads. */
export const isGateJudgedPath = (path: string): boolean => gatePath(path) || censusMapPath(path);

/** W1-T17632: gate paths a filed task's own `files:` entry never grants. Scanner ignore files, CI workflows and the
 *  security, merge and review judges keep the required-CI, security and review-PASS gates; a baseline or exemption file
 *  keeps the operator's yes (W1-T13611). Everything else a filed task declares is the task contract's own grant. */
const NEVER_DECLARED_GRANT = /(?:^|\/)(?:osv-scanner\.toml|\.semgrepignore|\.gitleaksignore|\.trivyignore)$|^\.github\/|security|secret|code-scanning|merge-queue|ci-gate|^src\/lib\/review\.ts$|baseline|exempt|allow-?list|record-?only/i;

/** W1-T17632: the gate paths a FILED task's declared `files:` grant, read from the task contract the fix round carries.
 *  A run-unfiled PR's files are its own diff, so callers pass none for it. */
export function declaredGateGrants(files: readonly string[] | undefined): string[] {
  return (files ?? []).filter(path => isGateJudgedPath(path) && !NEVER_DECLARED_GRANT.test(path));
}

/** W1-T20416: protected files whose comments a filed task's round may edit when the task declares the file. */
const COMMENT_EDIT_FILES: ReadonlySet<string> = new Set(["src/lib/review.ts"]);

/** W1-T20416: the declared files in which a filed task's round may change comments and nothing else. A run-unfiled PR's
 *  files are its own diff, so callers pass none for it. */
export function declaredCommentGrants(files: readonly string[] | undefined): string[] {
  return (files ?? []).filter(path => COMMENT_EDIT_FILES.has(path));
}

/** Comments that a compiler, a coverage gate or a scanner obeys. Adding or moving one changes what is checked. */
const COMMENT_SWITCH = /@ts-|diff-cov|(?:c8|v8|istanbul|node:coverage)\s+(?:ignore|disable|enable)|nosem|codeql|lgtm|gitleaks|eslint|biome-ignore|sourceMappingURL|\/\/\/\s*</i;

/** True when the edit leaves every code token as it was and adds no line that holds a comment switch. A text the token
 *  scan cannot read to its end is never equal, so the gate still refuses it. */
function changesOnlyComments(change: FileChange): boolean {
  return !change.added.some(line => COMMENT_SWITCH.test(line)) &&
    tokensEqualWithoutComments(change.before.join("\n"), change.after.join("\n"));
}

export async function readPrConversation(prUrl: string, gh = ghJsonAsync): Promise<PrConversation> {
  try {
    const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/.exec(prUrl);
    if (!match) throw new Error("invalid PR URL");
    const pr = await gh(["pr", "view", prUrl, "--json", "author,body"], undefined, undefined, { fresh: true }) as {
      author: { login: string }; body: string;
    };
    const pages = await gh(["api", `repos/${match[1]}/${match[2]}/issues/${match[3]}/comments`, "--paginate", "--slurp"],
      undefined, undefined, { fresh: true });
    if (typeof pr.body !== "string" || typeof pr.author?.login !== "string" || !Array.isArray(pages) ||
      !pages.every(Array.isArray)) throw new Error("malformed PR conversation");
    const texts = [pr.body];
    for (const comment of pages.flat()) {
      if (typeof comment.body !== "string" || typeof comment.user?.login !== "string") throw new Error("malformed PR comment");
      if (comment.user.type !== "Bot" && !comment.user.login.endsWith("[bot]") &&
        (comment.user.login === pr.author.login || ["OWNER", "MEMBER", "COLLABORATOR"].includes(comment.author_association))) texts.push(comment.body);
    }
    const instructions = texts.filter(text => /fix (?:lane|round|worker)/i.test(text) && /do not|don't|never/i.test(text));
    return { body: pr.body, instructions };
  } catch (error) {
    return { unreadable: String(error) };
  }
}

type FileChange = { file: string; before: string[]; after: string[]; added: string[] };

export function gateGrantFile(path: string): string {
  return /^((?:test|scripts)\/.+\.[cm]?[jt]sx?)#.+$/.exec(path)?.[1] ?? path;
}

/** Full-context diffs retain the map declaration even when only a distant entry changes. */
function changes(diff: string): FileChange[] {
  const out: FileChange[] = [];
  let current: FileChange | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { current = undefined; inHunk = false; }
    // Inside a hunk, "+++ " can be Git's addition marker followed by source beginning with "++ ".
    else if (!inHunk && line.startsWith("+++ ")) {
      const raw = line.slice(4);
      if (raw === "/dev/null") continue;
      const path = raw.startsWith('"') ? JSON.parse(raw.replace(/(?:\\[0-7]{3})+/g, bytes =>
        JSON.stringify(Buffer.from([...bytes.matchAll(/\\([0-7]{3})/g)].map(match => parseInt(match[1]!, 8))).toString("utf8")).slice(1, -1))) as string : raw;
      out.push(current = { file: path.slice(2), before: [], after: [], added: [] });
    } else if (line.startsWith("@@ ")) inHunk = true;
    else if (current && inHunk) {
      if (line.startsWith(" ")) { current.before.push(line.slice(1)); current.after.push(line.slice(1)); }
      else if (line.startsWith("-")) current.before.push(line.slice(1));
      else if (line.startsWith("+")) { current.after.push(line.slice(1)); current.added.push(line.slice(1)); }
    }
  }
  return out;
}

function mapKeys(source: string): Set<string> {
  const keys = new Set<string>();
  if (!exemptionName.test(source)) return keys;
  // Strip mode refuses a constructor parameter property. Only key names are read here, so no offset has to survive.
  const tree = parse(stripTypeScriptTypes(source, { mode: "transform" }), { ecmaVersion: "latest", sourceType: "module" });
  const literalKey = (node: AnyNode): string | undefined => node.type === "Identifier" ? node.name
    : node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "number") ? String(node.value) : undefined;
  const walk = (node: AnyNode) => {
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" &&
      exemptionName.test(node.id.name)) {
      const init = node.init?.type === "CallExpression" && node.init.callee.type === "MemberExpression" &&
        node.init.callee.object.type === "Identifier" && node.init.callee.object.name === "Object" &&
        node.init.callee.property.type === "Identifier" && node.init.callee.property.name === "freeze"
        ? node.init.arguments[0] : node.init;
      for (const property of init?.type === "ObjectExpression" ? init.properties : []) {
        if (property.type !== "Property" || (property.computed && property.key.type !== "Literal")) continue;
        const key = literalKey(property.key);
        if (key !== undefined) keys.add(`${node.id.name}#${key}`);
      }
      if (init?.type === "NewExpression" && init.callee.type === "Identifier" && init.callee.name === "Map" &&
        init.arguments[0]?.type === "ArrayExpression") {
        for (const entry of init.arguments[0].elements) {
          if (entry?.type !== "ArrayExpression" || entry.elements[0]?.type !== "Literal") continue;
          const key = literalKey(entry.elements[0]);
          if (key !== undefined) keys.add(`${node.id.name}#${key}`);
        }
      }
    }
    if (node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
      node.callee.object.type === "Identifier" && exemptionName.test(node.callee.object.name) &&
      node.callee.property.type === "Identifier" && node.callee.property.name === "set" && node.arguments[0]?.type === "Literal") {
      const key = literalKey(node.arguments[0]);
      if (key !== undefined) keys.add(`${node.callee.object.name}#${key}`);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const child of value) if (child && typeof child.type === "string") walk(child);
      } else if (value && typeof value === "object" && "type" in value) walk(value as AnyNode);
    }
  };
  walk(tree);
  return keys;
}

/** True only when the checkout reads and the candidate is no commit in it: the fix push sends exactly that sha, so
 *  git cannot land it, and there is no round diff to judge. Any unreadable answer is false, so the caller refuses. */
async function candidateIsNoCommitHere(input: { worktree: string; head: string;
  git: (worktree: string, args: string[]) => Promise<string> }): Promise<boolean> {
  try {
    if ((await input.git(input.worktree, ["rev-parse", "--is-inside-work-tree"])).trim() !== "true") return false;
  } catch {
    return false; // an unreadable checkout is not evidence of anything: the caller refuses
  }
  try {
    await input.git(input.worktree, ["cat-file", "-e", `${input.head}^{commit}`]);
    return false;
  } catch {
    return true; // the readable checkout holds no such commit
  }
}

/** Grants use the existing scope question's exact paths; a map key is requested as `file#key`. */
/**
 * W1-T14449 design F: the touched gate files a merged judge rules on whole for this round's own diff. The self-serve
 * ledger judge's verdict, admitted or refused, is acted on before any push (a refused one never leaves the worktree);
 * W1-T13378 admits a verb registration only when its change is the PR's own new verb rows and nothing else. Any other
 * file, or any other entry in a file, stays the gate's to judge.
 */
export async function mergedJudgeSettled(input: {
  files: readonly string[]; worktree: string; roundStartSha?: string; head?: string;
  git: (worktree: string, args: string[]) => Promise<string>;
  selfServe: () => Promise<SelfServeRoundOutcome>;
}): Promise<ReadonlySet<string>> {
  const settled = new Set<string>();
  if (input.files.some(isSelfServeBaseline)) {
    const verdict = await input.selfServe();
    if (verdict.kind !== "untouched" && input.files.includes(verdict.path)) settled.add(verdict.path);
  }
  const verbFiles = input.files.filter(isVerbRegistrationPath);
  const { roundStartSha, head } = input;
  if (verbFiles.length === 0 || !roundStartSha || !head) return settled;
  const git = (args: string[]) => input.git(input.worktree, args);
  const changes: RegistrationChange[] = await Promise.all(verbFiles.map(async (path) => {
    try { return { path, before: await git(["show", `${roundStartSha}:${path}`]), after: await git(["show", `${head}:${path}`]) }; }
    catch (error) { return { path, error: `registration evidence unreadable: ${String(error)}` }; }
  }));
  for (const path of ownVerbRegistrationPaths(await withPrAddedVerbs(changes, git, head))) settled.add(path);
  return settled;
}

export async function gateLooseningRefusal(input: {
  worktree: string; roundStartSha?: string; head?: string;
  git: (worktree: string, args: string[]) => Promise<string>;
  conversation: () => Promise<PrConversation>;
  grantedPaths: () => Promise<readonly string[]>;
  /** W1-T20416: files in which this round may change comments only, from {@link declaredCommentGrants}. */
  commentGrants?: readonly string[];
  /** Told why a push was left unjudged: its candidate is no commit in a readable checkout. */
  unjudged?: (why: string) => void;
  /** The harness's own merge of main this round: protected paths it staged from that exact main sha. */
  mainCarried?: { main: string; paths: ReadonlySet<string> };
  /** Design F: of the touched gate files, those a merged judge rules on whole for this round's own diff: an admitted
   *  file lands, and a refused one is refused by that judge before any push. Asked only when a gate file is touched. */
  judgedElsewhere?: (files: readonly string[]) => Promise<ReadonlySet<string>>;
}): Promise<GateRefusal | undefined> {
  const refusal = (reason: string, files: string[], extra = ""): GateRefusal => ({ reason, files,
    detail: `${reason}: the operator's yes naming the exact path${extra} is required before a fix-lane push: ${files.join(", ")}` });
  let diff: string, files: FileChange[];
  let candidate: string | undefined = input.head?.trim() || undefined;
  try {
    if (!input.roundStartSha) throw new Error("round starting head unavailable");
    // Push adapters may omit their candidate SHA. Resolve it from this round's worktree,
    // never from the PR head, so the diff remains scoped to the round's own work.
    candidate ??= (await input.git(input.worktree, ["rev-parse", "HEAD"])).trim() || undefined;
    if (!candidate) throw new Error("round candidate unavailable");
    diff = await input.git(input.worktree, ["diff", "--no-renames", "--text", "--unified=1000000", input.roundStartSha, candidate, "--"]);
    files = changes(diff);
  } catch (error) {
    if (input.roundStartSha && candidate && await candidateIsNoCommitHere({ ...input, head: candidate })) {
      input.unjudged?.(`candidate ${candidate} is no commit in ${input.worktree}; git cannot push it`);
      return undefined;
    }
    const reason = String(error);
    return { reason: "gate-diff-unreadable", files: [], error: reason,
      detail: `cannot verify the round's gate diff: ${reason}` };
  }
  const additions: Array<{ file: string; key: string }> = [];
  try {
    for (const change of files.filter(change => censusMapPath(change.file))) {
      const before = mapKeys(change.before.join("\n"));
      for (const entry of mapKeys(change.after.join("\n"))) {
        if (!before.has(entry)) additions.push({ file: change.file, key: entry.slice(entry.indexOf("#") + 1) });
      }
    }
  } catch (error) {
    const reason = String(error);
    return { reason: "gate-diff-unreadable", files: files.map(change => change.file), error: reason,
      detail: `cannot verify census maps: ${reason}` };
  }
  const gates = files.filter(change => gatePath(change.file));
  const judged = gates.filter(change => change.added.some(line => line.trim() !== "") &&
    classifyInstrumentChange(diff, files.map(entry => entry.file), change.file) !== "tightening");
  // A path the harness's merge of main staged, and that the candidate still holds byte for byte as that main has it,
  // is main's reviewed content, not this round's addition (W1-T10598); any edit on top of it is judged as usual.
  const fromMain = new Set<string>();
  const carried = input.mainCarried;
  const carriedFiles = carried === undefined ? [] : [...new Set([...judged.map(change => change.file),
    ...additions.map(entry => entry.file)])].filter(file => carried.paths.has(file));
  for (const file of carriedFiles) {
    try {
      const [atHead, atMain] = await Promise.all([candidate, carried!.main].map(async sha =>
        (await input.git(input.worktree, ["rev-parse", "--verify", "--quiet", `${sha}:${file}`])).trim()));
      if (atHead && atHead === atMain) fromMain.add(file);
    } catch {
      // Either copy unreadable: the path stays the round's own and is judged below, never let through.
    }
  }
  const roundOwn = new Set([...judged.map(change => change.file), ...additions.map(entry => entry.file)].filter(file => !fromMain.has(file)));
  let elsewhere: ReadonlySet<string> = new Set();
  if (roundOwn.size > 0 && input.judgedElsewhere) {
    try { elsewhere = await input.judgedElsewhere([...roundOwn]); }
    catch {
      // A merged judge that cannot answer admits nothing: every touched file is judged here as before.
    }
  }
  const settled = (file: string) => fromMain.has(file) || elsewhere.has(file);
  const blocked = judged.filter(change => !settled(change.file));
  additions.splice(0, additions.length, ...additions.filter(entry => !settled(entry.file)));
  // invariant tightening-still-lands: a round that only tightens, or touches no such file, is pushed as before.
  if (blocked.length === 0 && additions.length === 0) return undefined;
  const conversation = await input.conversation();
  const touched = [...new Set([...blocked.map(change => change.file), ...additions.map(change => change.file)])];
  if ("unreadable" in conversation) return refusal("pr-conversation-unreadable", touched);
  const ownerRefused = touched.filter(file => conversation.instructions.some(text => text.includes(file) ||
    /baseline|exclusion|ignore|waiver/i.test(text)));
  if (ownerRefused.length > 0) return refusal("owner-refusal", ownerRefused);
  let granted: readonly string[] = [];
  try { granted = await input.grantedPaths(); }
  catch (error) {
    // An unreadable grant record grants nothing (operator ruling 2026-11-23): the push is refused, never let through.
    const reason = String(error);
    return { ...refusal(additions.length > 0 ? "census-map-key-added" : "gate-loosening", touched),
      error: reason, detail: `operator grant unreadable; no exemption can be verified: ${reason}` };
  }
  const keys = additions.filter(({ file, key }) => !granted.includes(`${file}#${key}`));
  if (keys.length > 0) return { ...refusal("census-map-key-added", [...new Set(keys.map(entry => entry.file))], " and key"),
    keys: keys.map(({ file, key }) => `${file}#${key}`) };
  const keyGrantedFiles = new Set(additions.map(entry => entry.file));
  const ungranted = blocked.filter(change => !granted.includes(change.file) && !keyGrantedFiles.has(change.file) &&
    !(input.commentGrants?.includes(change.file) && changesOnlyComments(change)));
  return ungranted.length > 0 ? refusal("gate-loosening", ungranted.map(change => change.file)) : undefined;
}
