#!/usr/bin/env node
// scripts/prose-load.mjs (W1-T12043)
//
// Measures how hard each kind of text in this repository is to read, for a gardener to pick what
// to rewrite first. For each kind it reports the share of sentences over 25 words, the words in
// capitals and the glossary words not to use, with the ten worst files.
// It is a measurement and never a gate: docs/operator-message-standard.md forbids a readability
// gate, and the operator ruled on 2026-10-24 that excess prose does not block a merge. It exits 0
// whatever it measures. A kind it cannot read is reported as `unread`, with the reason.
// Output: a table for a person, then one JSON line for a program.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parse as parseYaml } from "yaml";
import { isMainModule } from "./lib/argv.mjs";
import { git as spawnGit } from "./lib/git.mjs";
import { isHashCommentFile, lineIsComment, MEASURED_ROOTS } from "./comment-load-ratchet.mjs";

/** A description has 25 words or fewer (docs/plain-language.md, rule 1). */
export const LONG_SENTENCE_WORDS = 25;
export const WORST_FILE_COUNT = 10;
/** The newest commits whose subjects are measured. */
export const COMMIT_COUNT = 1000;

export const KINDS = [
  "agent-rules",
  "documents",
  "code-comments",
  "task-titles",
  "commit-subjects",
  "escalations",
  "command-help",
];

/** Inline code and a template interpolation become this one word. It is never a capital or a glossary word. */
export const CODE = "\uE000";

/** Abbreviations written in capitals by convention. They are not words in capitals for stress. */
const ACRONYMS = new Set([
  "AI", "API", "ASD", "AWS", "CI", "CLI", "CPU", "CSV", "DNS", "EACCES", "EEXIST", "ENOENT", "EOF",
  "EPERM", "ESM", "ESRCH", "FIXME", "GB", "GC", "GCP", "HTTP", "HTTPS", "ID", "IDS", "IO", "JS",
  "JSON", "KB", "LCOV", "LLM", "MB", "MCP", "MD", "NPM", "NUL", "OK", "OOM", "OS", "PID", "PR",
  "PRS", "POSIX", "RAM", "RFC", "SDK", "SHA", "SIGINT", "SIGKILL", "SIGTERM", "SQL", "SSH", "STE",
  "TLS", "TODO", "TS", "TSV", "TTL", "UI", "URL", "UTC", "UX", "VM", "YAML",
]);

const PATH_EXTENSION_RE = /\.(?:[cm]?[jt]s|tsx|md|json|ndjson|ya?ml|sh|tsv|toml|gz|txt|lcov)$/i;

/**
 * Is `core` (a token without its surrounding punctuation) read by a machine rather than a
 * person? Task ids, pull request numbers, file paths, links, flags, ledger step names,
 * identifiers in code and commit hashes keep their exact form (docs/plain-language.md), so they
 * are not counted as words.
 */
export function isMachineToken(core) {
  if (/^\d+(?:[.,:]\d+)*%?$/.test(core)) return false;
  return (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(core) ||
    /[\w.~-]\/[\w.*~-]|^\.{0,2}\/\w/.test(core) ||
    PATH_EXTENSION_RE.test(core) ||
    /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+$/.test(core) && /\d/.test(core) ||
    /[A-Z][A-Z0-9]*-T\d+/.test(core) ||
    /^#\d+$/.test(core) ||
    /^--?[a-z]/i.test(core) ||
    /^@\w/.test(core) ||
    /_/.test(core) ||
    /^[a-z]+[A-Z]/.test(core) ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(core) ||
    /^[0-9a-f]{7,40}$/.test(core) && /\d/.test(core) && /[a-f]/.test(core)
  );
}

const EDGE_RE = /^[\s()[\]{}"'“”‘’,;:.!?*_<>]+|[\s()[\]{}"'“”‘’,;:.!?*_<>]+$/g;
const NON_WORD_EDGE_RE = /^[^\p{L}\p{N}\uE000]+|[^\p{L}\p{N}\uE000]+$/gu;

/** The words a person reads in one unit. Inline code is one word; a machine-read token is none. */
export function wordsOf(unit) {
  const words = [];
  for (const token of unit.split(/\s+/)) {
    if (token.includes(CODE)) {
      words.push(CODE);
      continue;
    }
    const core = token.replace(EDGE_RE, "");
    if (core === "" || isMachineToken(core)) continue;
    const word = core.replace(NON_WORD_EDGE_RE, "");
    if (word !== "") words.push(word);
  }
  return words;
}

/** A word written in capitals to stress it: two letters or more, no lower case, not a known abbreviation. */
export function isCapitalWord(word) {
  return /^[A-Z][A-Z'’-]*[A-Z]$/.test(word) && !ACRONYMS.has(word);
}

const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/;
const SENTENCE_END_RE = /(?<=[.!?])["'”’)\]*]*\s+(?=["'“‘(\[*\uE000]*[\p{Lu}\p{N}\uE000])/u;

/** Text with code removed: a fenced block goes, inline code becomes one word, a link keeps its text. */
function plainText(text) {
  const kept = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (!fenced) kept.push(line);
  }
  return kept
    .join("\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/``[^`\n]+``|`[^`\n]+`/g, CODE)
    .replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/g, "$1")
    .replace(/<\/?[a-z][^>\n]*>/gi, " ");
}

/**
 * The units of a text, the way the one-off measurement split them: a list item, a heading and a
 * table cell each stand alone, and a list item is one unit whatever its punctuation. Other
 * paragraphs are split into sentences at a full stop, question mark or exclamation mark.
 */
export function unitsOf(text) {
  const blocks = [];
  let current;
  const close = () => {
    if (current !== undefined) blocks.push(current);
    current = undefined;
  };
  for (const raw of plainText(text).split("\n")) {
    const line = raw.replace(/^\s*>\s?/, "");
    if (line.trim() === "") {
      close();
    } else if (/^\s*#{1,6}\s/.test(line)) {
      close();
      blocks.push({ list: true, text: line.replace(/^\s*#+\s*/, "") });
    } else if (/^\s*\|/.test(line)) {
      close();
      const cells = line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/);
      if (!cells.every((cell) => /^\s*:?-+:?\s*$/.test(cell))) {
        for (const cell of cells) blocks.push({ list: false, text: cell });
      }
    } else if (LIST_ITEM_RE.test(line)) {
      close();
      current = { list: true, text: line.replace(LIST_ITEM_RE, "") };
    } else if (current === undefined) {
      current = { list: false, text: line };
    } else {
      current.text += ` ${line.trim()}`;
    }
  }
  close();
  return blocks
    .flatMap((block) => (block.list ? [block.text] : block.text.split(SENTENCE_END_RE)))
    .map((unit) => unit.trim())
    .filter((unit) => unit !== "");
}

/**
 * The words docs/glossary.md says not to use. A word the glossary qualifies, as in
 * "lane (for this meaning)", is wrong only in one meaning, so a count cannot tell and leaves it out.
 */
export function avoidedTerms(glossary) {
  const terms = new Set();
  for (const line of glossary.split("\n")) {
    if (!line.trimStart().startsWith("|")) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
    if (cells.length < 3 || /^do not use$/i.test(cells[2]) || /^:?-+:?$/.test(cells[2])) continue;
    for (const entry of cells[2].split(",")) {
      const term = entry.trim().toLowerCase();
      if (term !== "" && !term.includes("(") && !/^[—–-]$/.test(term)) terms.add(term);
    }
  }
  return [...terms].sort();
}

/** How often each term occurs among the words of one unit, compared whole word by whole word. */
function avoidedCount(words, terms) {
  const lower = words.filter((word) => word !== CODE).map((word) => word.toLowerCase());
  let count = lower.filter((word) => terms.single.has(word)).length;
  if (terms.phrases.length === 0) return count;
  const prose = ` ${lower.join(" ")} `;
  for (const phrase of terms.phrases) if (prose.includes(phrase)) count += prose.split(phrase).length - 1;
  return count;
}

/** The terms split for counting: one-word terms in a set, and each longer term padded with spaces. */
function termIndex(terms) {
  return { single: new Set(terms.filter((t) => !t.includes(" "))), phrases: terms.filter((t) => t.includes(" ")).map((t) => ` ${t} `) };
}

/** The counts for a list of units. */
export function measureUnits(units, terms) {
  const index = termIndex(terms);
  const counts = { sentences: 0, words: 0, longSentences: 0, capitalWords: 0, avoidedWords: 0 };
  for (const unit of units) {
    const words = wordsOf(unit);
    if (words.length === 0) continue;
    counts.sentences += 1;
    counts.words += words.length;
    if (words.length > LONG_SENTENCE_WORDS) counts.longSentences += 1;
    counts.capitalWords += words.filter(isCapitalWord).length;
    counts.avoidedWords += avoidedCount(words, index);
  }
  return counts;
}

const ratio = (part, whole, scale = 1) => (whole === 0 ? 0 : Math.round((part / whole) * scale * 1000) / 1000);

/** One kind's report from its texts: `{ file, text }`, where several texts may share one file. */
export function measureKind(texts, terms) {
  const byFile = new Map();
  for (const { file, text } of texts) {
    const units = byFile.get(file) ?? [];
    for (const unit of unitsOf(text)) units.push(unit);
    byFile.set(file, units);
  }
  const totals = { files: byFile.size, sentences: 0, words: 0, longSentences: 0, capitalWords: 0, avoidedWords: 0 };
  const files = [];
  for (const [file, units] of byFile) {
    const counts = measureUnits(units, terms);
    for (const key of ["sentences", "words", "longSentences", "capitalWords", "avoidedWords"]) totals[key] += counts[key];
    const score = counts.longSentences + counts.capitalWords + counts.avoidedWords;
    if (score > 0) files.push({ file, score, ...counts });
  }
  files.sort((a, b) => b.score - a.score || (a.file < b.file ? -1 : 1));
  return {
    ...totals,
    longSentenceShare: ratio(totals.longSentences, totals.sentences),
    capitalWordsPer1000Words: ratio(totals.capitalWords, totals.words, 1000),
    avoidedWordsPer1000Words: ratio(totals.avoidedWords, totals.words, 1000),
    worstFiles: files.slice(0, WORST_FILE_COUNT),
  };
}

/** Repo-relative paths of the files under `dir` that `accept` admits, sorted. A missing directory has none. */
function filesUnder(root, dir, accept) {
  let entries;
  try {
    entries = readdirSync(join(root, dir), { recursive: true, withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1).split("\\").join("/"))
    .filter((path) => !path.split("/").includes("node_modules") && accept(path))
    .sort();
}

const readText = (root, path) => readFileSync(join(root, path), "utf8");
const markdownFiles = (root, dir) => filesUnder(root, dir, (path) => path.endsWith(".md"));
const fileText = (root) => (file) => ({ file, text: readText(root, file) });
const existing = (root, paths) => paths.filter((path) => existsSync(join(root, path)));

const COMMENT_FILE_RE = /\.(?:[cm]?[jt]s|tsx|sh|ya?ml|toml)$/;

/** The comment blocks of one file: each run of comment lines, with the comment markers removed. */
export function commentBlocks(path, source) {
  const lines = source.split("\n");
  const hash = isHashCommentFile(path, lines[0] ?? "");
  const blocks = [];
  let block = [];
  lines.forEach((line, index) => {
    if (lineIsComment(line, { hash, index })) {
      block.push(line.trim().replace(/^(?:\/\/+|\/\*+|\*\/|\*|#+)\s?/, "").replace(/\s*\*\/\s*$/, ""));
    } else if (block.length > 0) {
      blocks.push(block.join("\n"));
      block = [];
    }
  });
  if (block.length > 0) blocks.push(block.join("\n"));
  return blocks;
}

/** One quoted or template literal starting at `start`: its text, with each interpolation as one word, and where it ends. */
function readLiteral(source, start) {
  const quote = source[start];
  let text = "";
  let i = start + 1;
  while (i < source.length && source[i] !== quote) {
    const c = source[i];
    if (quote !== "`" && c === "\n") break;
    if (c === "\\") {
      text += source[i + 1] === "n" ? "\n" : source[i + 1] ?? "";
      i += 2;
    } else if (quote === "`" && c === "$" && source[i + 1] === "{") {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "{") depth += 1;
        else if (source[i] === "}") depth -= 1;
        i += 1;
      }
      text += CODE;
    } else {
      text += c;
      i += 1;
    }
  }
  return { text, end: i + 1 };
}

/** The string and template literals of a source file that hold at least three words a person reads. */
export function proseLiterals(source) {
  const literals = [];
  let i = 0;
  while (i < source.length) {
    const pair = source.slice(i, i + 2);
    if (pair === "//") {
      const end = source.indexOf("\n", i);
      i = end < 0 ? source.length : end;
    } else if (pair === "/*") {
      const end = source.indexOf("*/", i + 2);
      i = end < 0 ? source.length : end + 2;
    } else if (source[i] === '"' || source[i] === "'" || source[i] === "`") {
      const { text, end } = readLiteral(source, i);
      if (wordsOf(text).length >= 3) literals.push(text);
      i = end;
    } else {
      i += 1;
    }
  }
  return literals;
}

const STRING_LITERAL = '"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'';
const COMMAND_ENTRY_RE = new RegExp(`syntax:\\s*(${STRING_LITERAL})\\s*,\\s*summary:\\s*(${STRING_LITERAL})`, "g");
const unquote = (literal) => (literal.startsWith('"') ? JSON.parse(literal) : literal.slice(1, -1).replace(/\\([\\'])/g, "$1"));

/** The help summary of each command in src/run-task.ts's COMMANDS registry, as scripts/rmd-help.mjs reads it. */
export function commandHelp(runTaskSource) {
  const block = runTaskSource.match(/const COMMANDS: readonly CommandSpec\[] = \[([\s\S]*?)\n\] as const/);
  if (!block) throw new Error("src/run-task.ts has no COMMANDS registry");
  return [...block[1].matchAll(COMMAND_ENTRY_RE)].map((m) => {
    const syntax = unquote(m[1]);
    return { file: syntax.split(/\s+/).slice(0, 2).join(" "), text: unquote(m[2]) };
  });
}

/** Every `title:` of a plan file, with the id above it. A block or multi-line title is joined into one line. */
export function taskTitles(path, source) {
  const lines = source.split("\n");
  const titles = [];
  let id;
  lines.forEach((line, index) => {
    const idMatch = line.match(/^\s*(?:-\s+)?id:\s*["']?([^"'\s#]+)/);
    if (idMatch) id = idMatch[1];
    const match = line.match(/^(\s*(?:-\s+)?)title:\s*(.*)$/);
    if (!match) return;
    const indent = match[1].length;
    const more = [];
    for (let next = index + 1; next < lines.length; next += 1) {
      const nextLine = lines[next];
      if (nextLine.trim() !== "" && nextLine.search(/\S/) <= indent) break;
      more.push(nextLine);
    }
    const value = [match[2], ...more].join("\n").trimEnd();
    const text = /^[>|]/.test(value) ? String(parseYaml(`t: ${value}`).t) : String(parseYaml(value.replace(/\n\s*/g, " ")) ?? "");
    titles.push({ file: id && lines.filter((l) => /^\s*(?:-\s+)?title:/.test(l)).length > 1 ? `${path}#${id}` : path, text });
  });
  return titles;
}

/** The newest commit subjects, from `git log`, each without its `type(scope):` prefix. */
function defaultGitLog(root) {
  const res = spawnGit(["log", `--max-count=${COMMIT_COUNT}`, "--format=%h%x09%s"], { cwd: root });
  if (res.status !== 0) throw new Error(`git log: ${(res.stderr || res.stdout || `exit ${res.status}`).trim()}`);
  return res.stdout;
}

export function commitSubjects(log) {
  return log
    .split("\n")
    .filter((line) => line.includes("\t"))
    .map((line) => {
      const [hash, subject] = line.split("\t");
      return { file: `commit ${hash}`, text: subject.replace(/^\w+(?:\([^)]*\))?!?:\s*/, "") };
    });
}

/** How to read each kind of text from a working tree. */
const READERS = {
  "agent-rules": (root) => [...existing(root, ["CLAUDE.md", "AGENTS.md"]), ...markdownFiles(root, "doctrine")].map(fileText(root)),
  documents: (root) => [...existing(root, ["README.md"]), ...markdownFiles(root, "docs")].map(fileText(root)),
  "code-comments": (root) =>
    MEASURED_ROOTS.flatMap((dir) =>
      filesUnder(root, dir, (path) => COMMENT_FILE_RE.test(path) || (!/\.[^/]*$/.test(path) && isHashCommentFile(path, readText(root, path).split("\n", 1)[0]))),
    ).flatMap((file) => commentBlocks(file, readText(root, file)).map((text) => ({ file, text }))),
  "task-titles": (root) =>
    [...existing(root, ["plan/tasks.yaml"]), ...filesUnder(root, "plan/tasks.d", (path) => /\.ya?ml$/.test(path))].flatMap((file) =>
      taskTitles(file, readText(root, file)),
    ),
  "commit-subjects": (root, deps) => commitSubjects(deps.gitLog(root)),
  escalations: (root) =>
    filesUnder(root, "src", (path) => /escalat[^/]*\.ts$/.test(path)).flatMap((file) =>
      proseLiterals(readText(root, file)).map((text) => ({ file, text })),
    ),
  "command-help": (root) => commandHelp(readText(root, "src/run-task.ts")),
};

/**
 * The measurements of every kind of text under `root`. A kind that cannot be read is reported as
 * `{ unread: reason }`, never as zero, so a gardener cannot mistake a failed read for clean text.
 */
export function measure(root, deps = {}) {
  const seams = { gitLog: defaultGitLog, ...deps };
  let terms = [];
  let glossary;
  try {
    terms = avoidedTerms(readText(root, "docs/glossary.md"));
    glossary = { terms: terms.length };
  } catch (error) {
    glossary = { unread: `docs/glossary.md: ${error.message}` };
  }
  const kinds = {};
  for (const kind of KINDS) {
    try {
      kinds[kind] = measureKind(READERS[kind](root, seams), terms);
    } catch (error) {
      kinds[kind] = { unread: error.message };
    }
  }
  return { measurement: "prose-load", longSentenceWords: LONG_SENTENCE_WORDS, glossary, kinds };
}

/** The table a person reads: one row for each kind, then each kind's worst files. */
export function renderTable(report) {
  const lines = [`Prose load: sentences over ${report.longSentenceWords} words, words in capitals, glossary words not to use`];
  if (report.glossary.unread) lines.push(`The glossary was not read: ${report.glossary.unread}`);
  lines.push("", "kind              files  sentences  over 25  share   capitals  not-to-use");
  for (const [kind, m] of Object.entries(report.kinds)) {
    if (m.unread) {
      lines.push(`${kind.padEnd(16)}  not read: ${m.unread}`);
      continue;
    }
    lines.push(
      `${kind.padEnd(16)}  ${String(m.files).padStart(5)}  ${String(m.sentences).padStart(9)}  ${String(m.longSentences).padStart(7)}  ` +
        `${(m.longSentenceShare * 100).toFixed(1).padStart(5)}%  ${String(m.capitalWords).padStart(8)}  ${String(m.avoidedWords).padStart(10)}`,
    );
  }
  for (const [kind, m] of Object.entries(report.kinds)) {
    if (m.unread || m.worstFiles.length === 0) continue;
    lines.push("", `The worst ${kind} (over 25 words, capitals, not-to-use):`);
    for (const f of m.worstFiles) lines.push(`  ${String(f.longSentences).padStart(5)} ${String(f.capitalWords).padStart(5)} ${String(f.avoidedWords).padStart(5)}  ${f.file}`);
  }
  return lines.join("\n");
}

/** Prints the table, then the JSON line. Returns the exit code, which is 0 whatever the text measures. */
export function main(argv, { write = (line) => process.stdout.write(`${line}\n`), deps } = {}) {
  const { values } = parseArgs({ args: argv, options: { root: { type: "string" } } });
  const report = measure(resolve(values.root ?? process.cwd()), deps);
  write(renderTable(report));
  write(JSON.stringify(report));
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
