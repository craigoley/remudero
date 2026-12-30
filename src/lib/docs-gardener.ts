import { createRequire } from "node:module";
import { systemClock, type Clock } from "./clock.js";
import { parse } from "yaml";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { listedLedgerFiles, openLedgerUnion, realLedgerFs } from "./ledger-union.js";

export type DocsRead = (path: string) => string;
export interface DocsFinding { kind: "unmapped_doc" | "stale_policy_value" | "undocumented_flag"; path: string; detail: string }
export function scanDocsDrift(read: DocsRead) {
  const files = read("docs/").split("\n").filter(p => /^docs\/[^/]+\.md$/.test(p) && p !== "docs/README.md");
  const map = read("docs/README.md");
  const guide = read("docs/operator-guide.md");
  const policy = parse(read("plan/policy.yaml"));
  const commands = read("src/run-task.ts");
  const findings: DocsFinding[] = [];
  let skipped = 0;
  const links = [...map.matchAll(/\]\(([^)]+)\)/g)].map(m => m[1].replace(/^\.\//, "").split("#")[0]);
  for (const path of files) {
    if (!links.includes(path.slice(5)) && !links.includes(path)) findings.push({ kind: "unmapped_doc", path, detail: path });
    for (const line of read(path).split("\n")) {
      for (const m of line.matchAll(/([A-Za-z]\w*\.[A-Za-z]\w*)`?\s+(?:default|is)\s+`?([^`\s,;.]+)/g)) {
        const [group, key] = m[1].split(".");
        const value = policy?.[group]?.[key]?.value;
        if (!/^(true|false|-?\d+(?:\.\d+)?)$/.test(m[2]) || !["boolean", "number"].includes(typeof value)) { skipped++; continue; }
        if (String(value) !== m[2]) findings.push({ kind: "stale_policy_value", path, detail: line });
      }
    }
  }
  // Loaded here, not on import: the package unpacks its native parser into the user's cache folder as it loads, and every
  // rmd command imports this module, the read-only inspection included.
  const { parseSync } = createRequire(import.meta.url)("@swc/core") as typeof import("@swc/core");
  const source = parseSync(commands, { syntax: "typescript" });
  const entries: { name: string; syntax: string }[] = [];
  for (const item of source.body) {
    const statement = item.type === "ExportDeclaration" ? item.declaration : item;
    if (statement.type !== "VariableDeclaration") continue;
    for (const declaration of statement.declarations) {
      if (declaration.id.type !== "Identifier" || declaration.id.value !== "COMMANDS") continue;
      const initializer = declaration.init?.type === "TsConstAssertion" ? declaration.init.expression : declaration.init;
      if (initializer?.type !== "ArrayExpression") continue;
      for (const element of initializer.elements) {
        const entry = element?.expression;
        if (entry?.type !== "ObjectExpression") continue;
        const fields = new Map<string, string>();
        for (const property of entry.properties) {
          if (property.type !== "KeyValueProperty" ||
              (property.key.type !== "Identifier" && property.key.type !== "StringLiteral")) continue;
          if (property.value.type === "StringLiteral") {
            fields.set(property.key.value, property.value.value);
          } else if (property.value.type === "TemplateLiteral" && property.value.expressions.length === 0) {
            fields.set(property.key.value, property.value.quasis[0].cooked ?? property.value.quasis[0].raw);
          }
        }
        const name = fields.get("name");
        const syntax = fields.get("syntax");
        if (name && syntax) entries.push({ name, syntax });
      }
    }
  }
  for (const { name, syntax } of entries) {
    if (!guide.split("\n").some(line => line.startsWith("|") && new RegExp("(^|[^a-z0-9-])" + name + "([^a-z0-9-]|$)").test(line))) continue;
    for (const flag of new Set(syntax.match(/--[a-z][a-z0-9-]*/g) ?? [])) {
      if (!guide.includes(flag)) findings.push({ kind: "undocumented_flag", path: "docs/operator-guide.md", detail: `${name} ${flag}` });
    }
  }
  return { findings, skipped };
}

/** One scan of origin/main's docs per UTC day, told in one ledger row. It writes nothing else. */
export function docsGardenPass(stateDir: string, repoRoot: string, log: (step: string, data: Record<string, unknown>) => void, clock: Clock = systemClock) {
  return async () => {
    const day = clock.iso().slice(0, 10);
    const unread: string[] = [];
    const gap: { coldExcluded?: unknown } = {};
    const missed = (file: string) => { unread.push(file); };
    for await (const row of openLedgerUnion(stateDir, {
      sinceTs: `${day}T00:00:00.000Z`, step: ["docs_garden.shadow", "docs_garden.unreadable"],
      onUnreadArchive: missed, onUnreadLive: missed, onUnreadDirectory: missed,
      onColdExcluded: cold => { gap.coldExcluded = cold; missed("ledger-cold"); },
    })) {
      if ((row.step === "docs_garden.shadow" || row.step === "docs_garden.unreadable") && row.day === day) return;
    }
    // No row was found. That proves the day is open only if every ledger file was read, and a file of no known kind was not.
    unread.push(...listedLedgerFiles(stateDir, realLedgerFs).unclassified);
    if (unread.length > 0) { log("docs_garden.unreadable", { path: unread.join(","), day, reason: "daily history incomplete", ...gap }); return; }
    let path = "docs/";
    try {
      const sha = (await hostWorktreeGitAsync(repoRoot, ["rev-parse", "origin/main"])).trim();
      const files = await hostWorktreeGitAsync(repoRoot, ["ls-tree", "-r", "--name-only", sha, "docs"]);
      const bodies = new Map<string, string>([["docs/", files]]);
      for (path of [...new Set([...files.trim().split("\n").filter(p => /^docs\/[^/]+\.md$/.test(p)), "docs/README.md", "docs/operator-guide.md", "plan/policy.yaml", "src/run-task.ts"])]) {
        bodies.set(path, await hostWorktreeGitAsync(repoRoot, ["show", `${sha}:${path}`]));
      }
      const result = scanDocsDrift(p => bodies.get(p)!);
      const counts = Object.fromEntries(["unmapped_doc", "stale_policy_value", "undocumented_flag"].map(kind => [kind, result.findings.filter(f => f.kind === kind).length]));
      log("docs_garden.shadow", { day, sha, counts, skipped: result.skipped, findings: result.findings.slice(0, 20) });
    } catch (error) { log("docs_garden.unreadable", { day, path, reason: String(error) }); }
  };
}
