/** Finds the matching closing brace, skipping JSON strings and their escapes. */
function balancedEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i += 1;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth += 1;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Prefers the first JSON object with the required key, then the first JSON object, then null. */
export function firstBalancedJsonObject(text: string, requiredKey: string): Record<string, unknown> | null {
  let first: Record<string, unknown> | null = null;
  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = balancedEnd(text, start);
    if (end === -1) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    } catch {
      // Prose in braces can be balanced without being JSON. Keep looking for an answer.
      continue;
    }
    if (Object.hasOwn(parsed, requiredKey)) return parsed;
    first ??= parsed;
    start = end;
  }
  return first;
}
