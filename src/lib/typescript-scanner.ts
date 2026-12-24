/**
 * TypeScript's scanner, by its file and not by the name the package exports it under. 7.1 exports it as `typescript/ast`,
 * 7.0 as `typescript/unstable/ast`; the file is the same in both. A checkout can run new code over the previous lockfile's
 * packages: the install check is itself in run-task.ts, and a review worktree links its daemon's older tree. An import of
 * the new name ended the process there before anything could install (W1-T18433).
 *
 * It stays a static import. A `require` with a fallback loads under both names too, but tsx rewrites a required ES module,
 * and the rewritten scanner is over 15 times slower: the source censuses took 170 s of CI instead of 35 (W1-T18506).
 */
export { createScanner, SyntaxKind } from "../../node_modules/typescript/dist/ast/index.js";
