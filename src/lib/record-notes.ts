/**
 * W1-T18397: which changed paths are RECORDS: Markdown nothing runs and nothing obeys. Craig, 2026-12-23: a core pull
 * request that only adds records passes on its proofs, without an AI review. INVARIANT record-notes-only: a guide, doctrine
 * and the root rule files steer later work, so they are not records, and neither is any other file type.
 */
const RECORD_PATH = /^(?:docs\/(?:archive|audits|findings|forensics|recon|research)|reports)\/.+\.md$/;
/** The generated index names every page under docs/, so a new record changes it too. It is never a record alone. */
const RECORD_INDEX = "docs/docs-index.json";
/** Extended diff headers. Every content line of a unified diff starts with a space, +, - or \\, so none can imitate one. */
const REMOVED_OR_RENAMED = /^(?:deleted file mode|rename from|rename to|copy from|copy to) /m;

/** True when `paths`, the changed paths of `diff`, are added or edited records and nothing else. */
export function recordNotesOnly(paths: readonly string[], diff: string): boolean {
  return paths.some((path) => RECORD_PATH.test(path)) &&
    paths.every((path) => path === RECORD_INDEX || (RECORD_PATH.test(path) && !path.split("/").includes(".."))) &&
    !REMOVED_OR_RENAMED.test(diff);
}
