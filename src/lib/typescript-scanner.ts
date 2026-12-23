/**
 * TypeScript's scanner under the name the installed package gives it. 7.1 exports it as `typescript/ast`, 7.0 as
 * `typescript/unstable/ast`. A checkout can run new code over the previous lockfile's packages: the install check is
 * itself in run-task.ts, and a review worktree links its daemon's older tree. A static import of the new name ended
 * the process there before anything could install.
 */
import { createRequire } from "node:module";

type Scanner = Pick<typeof import("typescript/ast"), "createScanner" | "SyntaxKind">;

/** The scanner `load` finds under either name. Only an unknown subpath tries the older name; other errors throw. */
export function loadScanner(load: (specifier: string) => unknown): Scanner {
  try {
    return load("typescript/ast") as Scanner;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    return load("typescript/unstable/ast") as Scanner;
  }
}

export const { createScanner, SyntaxKind } = loadScanner(createRequire(import.meta.url));
export type SyntaxKind = import("typescript/ast").SyntaxKind;
