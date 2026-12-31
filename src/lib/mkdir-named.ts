import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";

function failingComponent(path: string): string {
  const prefixes = [path];
  for (let parent = dirname(path); parent !== prefixes.at(-1); parent = dirname(parent)) {
    prefixes.push(parent);
  }

  for (const prefix of prefixes.reverse()) {
    let stat;
    try {
      stat = statSync(prefix, { throwIfNoEntry: false });
    } catch (error) {
      // A parent without search permission can prevent stat from reaching this prefix.
      if ((error as NodeJS.ErrnoException).code !== "EACCES") return path;
    }
    if (stat?.isDirectory()) continue;
    if (stat) return prefix;

    const parent = dirname(prefix);
    try {
      accessSync(parent, constants.W_OK | constants.X_OK);
    } catch (error) {
      // A failed access probe can also mean the parent disappeared after stat.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") return parent;
    }
    break;
  }
  return path;
}

export function mkdirNamingComponent(path: string): void {
  try {
    mkdirSync(path, { recursive: true });
  } catch (cause) {
    const { code } = cause as NodeJS.ErrnoException;
    const component = failingComponent(path);
    throw Object.assign(new Error(`mkdir ${path} failed at ${component}: ${code}`, { cause }), { code });
  }
}
