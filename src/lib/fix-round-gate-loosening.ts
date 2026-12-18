import { stripTypeScriptTypes } from "node:module";
import { parse, type AnyNode } from "acorn";
import { ghJsonAsync } from "./github-transport.js";
import { classifyInstrumentChange, INSTRUMENT_SURFACE } from "./review.js";

export type PrConversation = { body: string; instructions: string[] } | { unreadable: string };
export type GateRefusal = { reason: string; files: string[]; detail: string; keys?: string[]; error?: string };
const instruments = new RegExp(INSTRUMENT_SURFACE.join("|"));
const exemptionName = /exempt|allow_?list|record_?only|baseline/i;
const gatePath = (path: string) => instruments.test(path) ||
  /(?:^|\/)(?:osv-scanner\.toml|\.semgrepignore|\.gitleaksignore|\.trivyignore)$/.test(path) ||
  path.startsWith(".github/semgrep/");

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
    else if (line.startsWith("+++ ")) {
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
  const tree = parse(stripTypeScriptTypes(source, { mode: "strip" }), { ecmaVersion: "latest", sourceType: "module" });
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

/** Grants use the existing scope question's exact paths; a map key is requested as `file#key`. */
export async function gateLooseningRefusal(input: {
  worktree: string; roundStartSha?: string; head?: string;
  admittedPaths?: readonly string[];
  git: (worktree: string, args: string[]) => Promise<string>;
  conversation: () => Promise<PrConversation>;
  grantedPaths: () => Promise<readonly string[]>;
}): Promise<GateRefusal | undefined> {
  const refusal = (reason: string, files: string[], extra = ""): GateRefusal => ({ reason, files,
    detail: `${reason}: the operator's yes naming the exact path${extra} is required before a fix-lane push: ${files.join(", ")}` });
  let diff: string, files: FileChange[];
  try {
    if (!input.roundStartSha) throw new Error("round starting head unavailable");
    // Push adapters may omit their candidate SHA. Resolve it from this round's worktree,
    // never from the PR head, so the diff remains scoped to the round's own work.
    const candidate = input.head?.trim() || (await input.git(input.worktree, ["rev-parse", "HEAD"])).trim();
    if (!candidate) throw new Error("round candidate unavailable");
    diff = await input.git(input.worktree, ["diff", "--no-renames", "--text", "--unified=1000000", input.roundStartSha, candidate, "--"]);
    files = changes(diff);
  } catch (error) {
    const reason = String(error);
    return { reason: "gate-diff-unreadable", files: [], error: reason,
      detail: `cannot verify the round's gate diff: ${reason}` };
  }
  const additions: Array<{ file: string; key: string }> = [];
  try {
    for (const change of files.filter(change => /^(?:test|scripts)\/.+\.[cm]?[jt]sx?$/.test(change.file))) {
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
  const admittedPaths = new Set(input.admittedPaths ?? []);
  const gates = files.filter(change => gatePath(change.file));
  const blocked = gates.filter(change => change.added.some(line => line.trim() !== "") &&
    classifyInstrumentChange(diff, files.map(entry => entry.file), change.file) !== "tightening" &&
    !admittedPaths.has(change.file));
  if (blocked.length === 0 && additions.length === 0) return undefined;
  const touched = [...new Set([...blocked.map(change => change.file), ...additions.map(change => change.file)])];
  const conversation = await input.conversation();
  if ("unreadable" in conversation) return refusal("pr-conversation-unreadable", touched);
  const ownerRefused = touched.filter(file => conversation.instructions.some(text => text.includes(file) ||
    /baseline|exclusion|ignore|waiver/i.test(text)));
  if (ownerRefused.length > 0) return refusal("owner-refusal", ownerRefused);
  let granted: readonly string[] = [];
  try { granted = await input.grantedPaths(); }
  catch (error) {
    const reason = String(error);
    return { ...refusal(additions.length > 0 ? "census-map-key-added" : "gate-loosening", touched),
      error: reason, detail: `operator grant unreadable; no exemption can be verified: ${reason}` };
  }
  const keys = additions.filter(({ file, key }) => !granted.includes(`${file}#${key}`));
  if (keys.length > 0) return { ...refusal("census-map-key-added", [...new Set(keys.map(entry => entry.file))], " and key"),
    keys: keys.map(({ file, key }) => `${file}#${key}`) };
  const keyGrantedFiles = new Set(additions.map(entry => entry.file));
  const ungranted = blocked.filter(change => !granted.includes(change.file) && !keyGrantedFiles.has(change.file));
  return ungranted.length > 0 ? refusal("gate-loosening", ungranted.map(change => change.file)) : undefined;
}
