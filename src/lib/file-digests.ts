/**
 * lib/file-digests.ts — the sha256 of each of a list of files, taken on a thread of its own.
 *
 * For a caller whose main thread is about to do blocking work: the thread goes on reading meanwhile, which awaited reads
 * on the caller's own loop cannot. One fixed buffer serves every file, so memory does not grow with a file's size.
 */
import { SHARE_ENV, Worker } from "node:worker_threads";

import { threadName } from "./thread-names.js";

/** Plain CommonJS, so the thread loads nothing but Node's own modules. A file that cannot be read sends no digest. */
const FILE_DIGESTS_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const { closeSync, openSync, readSync } = require("node:fs");
const { createHash } = require("node:crypto");
const chunk = Buffer.allocUnsafe(1 << 20);
for (const path of workerData.paths) {
  const hash = createHash("sha256");
  try {
    const fd = openSync(path, "r");
    try {
      for (let size; (size = readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, size));
    } finally {
      closeSync(fd);
    }
  } catch {
    // deliberate: no digest is the answer for a file that cannot be read; the caller reads it itself.
    continue;
  }
  parentPort.postMessage([path, hash.digest("hex")]);
}
`;

/**
 * The hex sha256 of each of `paths` that could be read. A path missing from the answer was not hashed: it could not be read,
 * `signal` aborted first, or the thread ended early or never started. The caller must then read that file itself, and never
 * take it as checked. Never rejects.
 */
export function fileDigestsOnThread(paths: readonly string[], signal?: AbortSignal): Promise<ReadonlyMap<string, string>> {
  const digests = new Map<string, string>();
  if (paths.length === 0 || signal?.aborted) return Promise.resolve(digests);
  return new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(FILE_DIGESTS_SOURCE, { eval: true, name: threadName("fileDigests"), execArgv: [], env: SHARE_ENV, workerData: { paths } });
    } catch {
      // deliberate: a thread that cannot start has hashed nothing, and an answer with no digest says exactly that.
      resolve(digests);
      return;
    }
    const stop = (): void => void worker.terminate();
    signal?.addEventListener("abort", stop, { once: true });
    worker.on("message", ([path, digest]: [string, string]) => digests.set(path, digest));
    // An error ends the thread, and "exit" follows it: the files it had not hashed are missing from the answer.
    worker.on("error", () => {});
    worker.on("exit", () => {
      signal?.removeEventListener("abort", stop);
      resolve(digests);
    });
  });
}
