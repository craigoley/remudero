/**
 * W1-T17543 — THE FACTS THE RISK JUDGE IS SHOWN RATHER THAN LEFT TO DOUBT.
 *
 * #22940 added one line to the master plan, a relative link to a heading in a forensics doc, for a task whose one
 * dependency had merged. The handed-off-head judge escalated it high at 0.60 on two doubts: whether the link target
 * exists and whether the dependency merged. Both are checkable, so this module checks them and the prompt states the
 * answers (risk-judge.ts renders them as COMPUTED FACTS):
 *
 *   - each relative markdown link an added line of a markdown file makes: is its path added or deleted by the change,
 *     or present at origin/main in the judge's checkout; and does an anchor it names slug a heading in that file;
 *   - each `depends_on` task's merge state, from the merged-task projection the dispatcher writes (merged PRs'
 *     `Remudero-Task:` trailers unioned with their `run-<id>-*` branches), never a shard's `status:`.
 *
 * No new GitHub call: the links come from the change view the judge already reads (a changed file's `status` and
 * `previousPath` are the REST row's `status` and `previous_filename`, never rendered). A fact that cannot be read is
 * stated as unreadable, never as present.
 *
 * risk-judge.ts's RISK_JUDGE_INPUT_VERSION is the version of what the judge is shown. A head-keyed
 * `risk_judge.escalated` row records it, and the sweep judges once more a head escalated under an older version (or
 * none): #22940 sat held for hours on doubts these facts answer. Raise it when the input gains a fact that can settle
 * a hold. boundRiskJudgeComputedFacts keeps the facts within the mount's input budget before the plan text is cut,
 * dependencies first, then links, and names any cut; a throw from the orchestrator's `computedFacts` seam is shown
 * as unreadable facts, never as an empty (all-clear) set.
 *
 * The fact shapes live in risk-judge.ts (RiskJudgeLinkFact, RiskJudgeDependencyFact, RiskJudgeComputedFacts) so this
 * module only imports from it. A link fact names the changed file whose added line links (`from`), the target as
 * written, the repository path it resolves to (absent outside the repository) and any anchor; `anchorState` is set
 * when the link names an anchor in a file that exists after the change, and `why` says why a state is unreadable. A
 * dependency fact's `source` is the credit that resolved it (trailer, head-branch). `mergedAsOf` is the projection's
 * `generated_at`; `unreadable` names a whole read that failed; `cut` is `kept of total` per list.
 */
import { readFile } from "node:fs/promises";
import { posix } from "node:path";

import type { RiskJudgeChangeView, RiskJudgeChangedFile, RiskJudgeComputedFacts, RiskJudgeDependencyFact, RiskJudgeLinkFact } from "./risk-judge.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/** One relative link an added line makes, resolved against the file that makes it. */
export interface AddedRelativeLink {
  from: string;
  target: string;
  /** The repository path; undefined when the link climbs out of the repository. */
  path?: string;
  anchor?: string;
}

const MARKDOWN_FILE = /\.(?:md|markdown|mdx)$/i;
const INLINE_LINK = /!?\[[^\]]*\]\(\s*(<[^>]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/;
const FENCE = /^ {0,3}(```|~~~)/;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** Percent-escapes decoded; a run that is not valid UTF-8 is kept as written, so the check reads it as written. */
function decoded(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
    const value = Buffer.from(run.replace(/%/g, ""), "hex").toString("utf8");
    return value.includes("\uFFFD") ? run : value;
  });
}

/** The link `target` written in `from`, resolved to a repository path and anchor; undefined when it is not relative. */
function resolveLink(from: string, rawTarget: string): AddedRelativeLink | undefined {
  const target = rawTarget.startsWith("<") && rawTarget.endsWith(">") ? rawTarget.slice(1, -1) : rawTarget;
  if (target === "" || target.startsWith("#") || target.startsWith("//") || SCHEME.test(target)) return undefined;
  const hash = target.indexOf("#");
  const pathPart = (hash < 0 ? target : target.slice(0, hash)).replace(/\?.*$/, "");
  const anchor = hash < 0 ? undefined : decoded(target.slice(hash + 1));
  if (pathPart === "") return undefined;
  const joined = pathPart.startsWith("/") ? decoded(pathPart).slice(1) : posix.join(posix.dirname(from), decoded(pathPart));
  const path = posix.normalize(joined).replace(/\/+$/, "");
  const inside = path !== ".." && !path.startsWith("../");
  return { from, target, ...(inside ? { path: path === "." ? "" : path } : {}), ...(anchor ? { anchor } : {}) };
}

/** Each relative markdown link the ADDED lines of the change's markdown files make, once per file and target.
 *  Fenced code and inline code spans are not links; a fence is tracked over the patch's kept lines, per hunk. */
export function relativeMarkdownLinksAdded(view: RiskJudgeChangeView): AddedRelativeLink[] {
  const links: AddedRelativeLink[] = [];
  const seen = new Set<string>();
  for (const file of view.files) {
    if (!MARKDOWN_FILE.test(file.path) || file.patch === undefined) continue;
    let fenced = false;
    for (const line of file.patch.split("\n")) {
      if (line.startsWith("@@")) {
        fenced = false;
        continue;
      }
      if (line.startsWith("-") || line.startsWith("\\")) continue;
      const text = line.slice(1);
      if (FENCE.test(text)) {
        fenced = !fenced;
        continue;
      }
      if (fenced || !line.startsWith("+")) continue;
      const prose = text.replace(/`[^`]*`/g, "");
      const targets = [...prose.matchAll(INLINE_LINK)].map((m) => m[1]!);
      const reference = REFERENCE_DEFINITION.exec(prose);
      if (reference) targets.push(reference[1]!);
      for (const raw of targets) {
        const link = resolveLink(file.path, raw);
        const key = `${file.path}\n${raw}`;
        if (link === undefined || seen.has(key)) continue;
        seen.add(key);
        links.push(link);
      }
    }
  }
  return links;
}

/** GitHub's heading anchor for one heading's text (github-slugger's rule): lower-cased, every character that is not a
 *  letter, mark, number, connector, hyphen or space dropped, each space a hyphen. `Recovered record 4 — W1-T16731`
 *  slugs to `recovered-record-4--w1-t16731`: the em dash is dropped and both spaces remain. */
export function githubHeadingSlug(text: string): string {
  let rendered = text.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1");
  let previous: string;
  do {
    previous = rendered;
    rendered = rendered.replace(/<[^>]*>/g, "");
  } while (rendered !== previous);
  return rendered.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "").replace(/ /g, "-");
}

const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const HTML_ANCHOR = /<a\s[^>]*\b(?:name|id)\s*=\s*["']([^"']+)["']/gi;

/** The heading text of each heading in `lines`, in order (ATX and setext; none inside a fence). */
function headingTexts(lines: readonly string[]): string[] {
  const texts: string[] = [];
  let fenced = false;
  let previous = "";
  for (const line of lines) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      previous = "";
      continue;
    }
    if (fenced) continue;
    const atx = ATX_HEADING.exec(line);
    if (atx) texts.push(atx[1] ?? "");
    else if (SETEXT_UNDERLINE.test(line) && previous.trim() !== "" && !/^ {0,3}(?:[#>|*+-]|\d+[.)])/.test(previous)) texts.push(previous);
    previous = atx ? "" : line;
  }
  return texts;
}

/** Every anchor a markdown document gives its headings (repeats suffixed `-1`, `-2`… as GitHub does), plus explicit
 *  `<a name|id="…">` anchors. */
export function githubHeadingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const occurrences = new Map<string, number>();
  for (const text of headingTexts(markdown.split(/\r?\n/))) {
    const base = githubHeadingSlug(text);
    let slug = base;
    while (occurrences.has(slug)) {
      const n = occurrences.get(base)! + 1;
      occurrences.set(base, n);
      slug = `${base}-${n}`;
    }
    occurrences.set(slug, 0);
    anchors.add(slug);
  }
  for (const m of markdown.matchAll(HTML_ANCHOR)) anchors.add(m[1]!);
  return anchors;
}

/** The text a patch's lines of one kind carry (`+` added, `-` deleted), hunk headers and the other kind left out. */
function patchSide(patch: string, side: "+" | "-"): string {
  return patch.split("\n").filter((line) => line.startsWith(side)).map((line) => line.slice(1)).join("\n");
}

/** The repository at origin/main, as the judge's checkout holds it. */
export interface OriginMainReader {
  /** Which of `paths` exist (as a file or a directory) at origin/main. Throws when origin/main cannot be read. */
  present(paths: readonly string[]): Promise<ReadonlySet<string>>;
  /** Each of `paths`' text at origin/main; a path absent from the result was not read. Throws when the read fails. */
  read(paths: readonly string[]): Promise<ReadonlyMap<string, string>>;
  /** The origin/main commit the reads are made at, so the prompt names what "exists at origin/main" was checked against. */
  commit?(): Promise<string>;
}

/** The git runner {@link originMainReader} uses: args and stdin in, stdout (latin1, so byte counts hold) out. */
export type OriginMainGit = (args: readonly string[], input?: string) => Promise<string>;

/** BACKSTOP: one git read of the judge's checkout. A read past it is unreadable, never a present path. */
export const RISK_JUDGE_FACT_GIT_TIMEOUT_MS = 60_000;
/** BACKSTOP: the stdout one such read may return; the largest markdown file on main was 2.7 MB on 2026-12-20. */
export const RISK_JUDGE_FACT_GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** The real reader: `git cat-file --batch-check`/`--batch` of origin/main's tree in `checkoutRoot`, through the
 *  hardened host git leaf, bounded by {@link RISK_JUDGE_FACT_GIT_TIMEOUT_MS} and {@link RISK_JUDGE_FACT_GIT_MAX_BUFFER}. */
export function originMainReader(
  checkoutRoot: string,
  git: OriginMainGit = (args, input) => hostWorktreeGitAsync(checkoutRoot, args, {
    timeout: RISK_JUDGE_FACT_GIT_TIMEOUT_MS, maxBuffer: RISK_JUDGE_FACT_GIT_MAX_BUFFER, encoding: "latin1",
    ...(input === undefined ? {} : { input }),
  }),
): OriginMainReader {
  let sha: Promise<string> | undefined;
  const main = (): Promise<string> => (sha ??= git(["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]).then((out) => {
    const resolved = out.trim();
    if (!/^[0-9a-f]{40,64}$/.test(resolved)) throw new Error("origin/main does not resolve to a commit in the judge's checkout");
    return resolved;
  }));
  return {
    commit: main,
    async present(paths) {
      const at = await main();
      const out = await git(["cat-file", "--batch-check"], paths.map((p) => `${at}:${p}\n`).join(""));
      const rows = out.split("\n");
      return new Set(paths.filter((_, i) => /^[0-9a-f]{40,64} (?:blob|tree) /.test(rows[i] ?? "")));
    },
    async read(paths) {
      const at = await main();
      const bytes = Buffer.from(await git(["cat-file", "--batch"], paths.map((p) => `${at}:${p}\n`).join("")), "latin1");
      const texts = new Map<string, string>();
      let offset = 0;
      for (const path of paths) {
        const end = bytes.indexOf(0x0a, offset);
        if (end < 0) break;
        const header = /^[0-9a-f]{40,64} (\w+) (\d+)$/.exec(bytes.subarray(offset, end).toString("latin1"));
        offset = end + 1;
        if (!header) continue;
        const size = Number(header[2]);
        if (header[1] === "blob") texts.set(path, bytes.subarray(offset, offset + size).toString("utf8"));
        offset += size + 1;
      }
      return texts;
    },
  };
}

const ADDED_STATUSES = new Set(["added", "copied", "renamed"]);

/** The change's own word on `path`: added, deleted, or undefined when it does not add or delete it. */
function changeState(files: readonly RiskJudgeChangedFile[], path: string): { state: "added" | "deleted"; file?: RiskJudgeChangedFile } | undefined {
  const file = files.find((f) => f.path === path);
  if (file?.status === "removed") return { state: "deleted" };
  if (file !== undefined && (ADDED_STATUSES.has(file.status ?? "") || (file.status === undefined && file.patch?.startsWith("@@ -0,0 ")))) {
    return { state: "added", file };
  }
  if (files.some((f) => f.status === "renamed" && f.previousPath === path)) return { state: "deleted" };
  return undefined;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Each added relative link's facts. A failed origin/main read leaves every path it would answer unreadable. */
export async function linkFacts(view: RiskJudgeChangeView, origin: OriginMainReader): Promise<RiskJudgeLinkFact[]> {
  const links = relativeMarkdownLinksAdded(view);
  const atMain = [...new Set(links.flatMap((l) => (l.path !== undefined && changeState(view.files, l.path) === undefined ? [l.path] : [])))];
  const present = atMain.length === 0 ? { read: new Set<string>() } : await origin.present(atMain)
    .then((read) => ({ read }), (err: unknown) => ({ failed: message(err) }));
  const anchoredAtMain = "read" in present
    ? [...new Set(links.flatMap((l) => (l.anchor !== undefined && l.path !== undefined && present.read.has(l.path) ? [l.path] : [])))] : [];
  const texts = anchoredAtMain.length === 0 ? { read: new Map<string, string>() } : await origin.read(anchoredAtMain)
    .then((read) => ({ read }), (err: unknown) => ({ failed: message(err) }));
  return links.map((link): RiskJudgeLinkFact => {
    const base = { from: link.from, target: link.target, ...(link.path === undefined ? {} : { path: link.path }),
      ...(link.anchor === undefined ? {} : { anchor: link.anchor }) };
    if (link.path === undefined) return { ...base, pathState: "outside" };
    const changed = changeState(view.files, link.path);
    if (changed?.state === "deleted") return { ...base, pathState: "deleted" };
    if (changed?.state === "added") {
      if (link.anchor === undefined) return { ...base, pathState: "added" };
      const patch = changed.file?.patch;
      if (patch === undefined) return { ...base, pathState: "added", anchorState: "unreadable", why: "the change's patch for that file was not supplied" };
      return { ...base, pathState: "added", anchorState: githubHeadingAnchors(patchSide(patch, "+")).has(link.anchor.toLowerCase()) ? "found" : "missing" };
    }
    if (!("read" in present)) return { ...base, pathState: "unreadable", why: present.failed };
    if (!present.read.has(link.path)) return { ...base, pathState: "absent" };
    if (link.anchor === undefined) return { ...base, pathState: "present" };
    if (!("read" in texts)) return { ...base, pathState: "present", anchorState: "unreadable", why: texts.failed };
    const text = texts.read.get(link.path);
    if (text === undefined) return { ...base, pathState: "present", anchorState: "unreadable", why: "it is not a file at origin/main" };
    return { ...base, pathState: "present", anchorState: anchorAtHead(link.anchor.toLowerCase(), text, view.files.find((f) => f.path === link.path)) };
  });
}

/** Whether `anchor` names a heading of a file present at origin/main once this change's own edits to it apply. */
function anchorAtHead(anchor: string, mainText: string, changed: RiskJudgeChangedFile | undefined): "found" | "added" | "removed" | "missing" {
  const atMain = githubHeadingAnchors(mainText).has(anchor);
  const patch = changed?.patch;
  if (patch === undefined) return atMain ? "found" : "missing";
  const added = githubHeadingAnchors(patchSide(patch, "+")).has(anchor);
  const deleted = githubHeadingAnchors(patchSide(patch, "-")).has(anchor);
  if (atMain && (!deleted || added)) return "found";
  if (added) return "added";
  return atMain ? "removed" : "missing";
}

/** The dispatcher's merged-task projection (`state/status.json`), or why it could not be read. */
export type MergedTaskProjection =
  | { kind: "read"; generatedAt?: string; tasks: ReadonlyMap<string, Record<string, unknown>> }
  | { kind: "unreadable"; why: string };

/** Read the projection the daemon's read refresher writes from merged PRs' trailers and run branches. */
export async function readMergedTaskProjection(
  statusPath: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<MergedTaskProjection> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await read(statusPath));
  } catch (err) {
    return { kind: "unreadable", why: `the merged-task projection ${statusPath} could not be read: ${message(err)}` };
  }
  const doc = parsed as { generated_at?: unknown; tasks?: unknown } | null;
  if (doc === null || typeof doc !== "object" || typeof doc.tasks !== "object" || doc.tasks === null) {
    return { kind: "unreadable", why: `the merged-task projection ${statusPath} has no tasks` };
  }
  return {
    kind: "read",
    ...(typeof doc.generated_at === "string" ? { generatedAt: doc.generated_at } : {}),
    tasks: new Map(Object.entries(doc.tasks as Record<string, Record<string, unknown>>)),
  };
}

/** Each dependency's merge state as the projection credits it; only its `merged` credit is read, never `status`. */
export function dependencyFacts(dependsOn: readonly string[], projection: MergedTaskProjection): RiskJudgeDependencyFact[] {
  return [...new Set(dependsOn)].map((taskId): RiskJudgeDependencyFact => {
    if (projection.kind === "unreadable") return { taskId, state: "unreadable", why: projection.why };
    const entry = projection.tasks.get(taskId);
    if (entry === undefined) return { taskId, state: "unreadable", why: "the merged-task projection has no entry for it" };
    if (entry.indeterminate === true) return { taskId, state: "unreadable", why: "its merge credit read was indeterminate" };
    if (entry.merged === false) return { taskId, state: "unmerged" };
    if (entry.merged !== true) return { taskId, state: "unreadable", why: "its projection entry carries no merged credit" };
    return { taskId, state: "merged", ...(typeof entry.source === "string" ? { source: entry.source } : {}),
      ...(typeof entry.prNumber === "number" ? { prNumber: entry.prNumber } : {}) };
  });
}

/** The handed-off-head judge's COMPUTED FACTS: links from the change view against origin/main, and the task's
 *  dependencies against the merged-task projection. A source is read only when there is something to check. */
export async function riskJudgeComputedFacts(opts: {
  view: RiskJudgeChangeView;
  dependsOn: readonly string[];
  originMain: OriginMainReader;
  mergedTasks: () => Promise<MergedTaskProjection>;
}): Promise<RiskJudgeComputedFacts> {
  const links = await linkFacts(opts.view, opts.originMain);
  const atMain = links.some((l) => l.pathState === "present" || l.pathState === "absent");
  const mainCommit = atMain && opts.originMain.commit !== undefined
    ? await opts.originMain.commit().then((sha) => sha.slice(0, 12), () => undefined) : undefined;
  const projection: MergedTaskProjection = opts.dependsOn.length === 0 ? { kind: "read", tasks: new Map() } : await opts.mergedTasks();
  return {
    links,
    dependencies: dependencyFacts(opts.dependsOn, projection),
    ...(mainCommit === undefined ? {} : { mainCommit }),
    ...(projection.kind === "read" && projection.generatedAt !== undefined ? { mergedAsOf: projection.generatedAt } : {}),
  };
}
