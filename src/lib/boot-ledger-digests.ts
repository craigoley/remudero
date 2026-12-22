/**
 * lib/boot-ledger-digests.ts — W1-T17905: a daemon start reads each archived ledger file once, not at every start.
 *
 * The boot reads the ledger union twice, for the run-child settlements and for the restart history, and each read
 * decompressed and parsed every archive in its window again. An archive is written once, so its rows of the steps a read
 * asks for are kept beside the ledger ({@link ledgerRotationDigests}) and a later start decompresses only the archives cut
 * since. OBSERVED 2026-12-22 over 14.3 h: the two boot phases took 39 s of a console start and 21 s of an ops start.
 *
 * FALSIFIER: test/ledger/a-daemon-start-reads-each-archived-ledger-file-once.test.ts.
 */

import { createHash } from "node:crypto";
import { ledgerRotationDigests, type LedgerRotationHook } from "./ledger-union.js";

/** Bump when the reduction below changes; a changed step list already makes its own version. */
const BOOT_DIGEST_VERSION = "1";

/** A boot read's archives, reduced to `steps` and kept under `holder`. A line that is not a whole row is kept too, so a
 *  read that counts torn lines counts the same ones. `pattern` replaces that filter for a read that has its own. */
export function bootLedgerDigests(stateDir: string, holder: string, steps: readonly string[], pattern?: RegExp): LedgerRotationHook {
  const wanted = new Set(steps);
  const rawPattern = pattern ?? new RegExp([...steps.map((name) => JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "^[^{]", "[^}]$"].join("|"));
  const reducerVersion = createHash("sha256").update(JSON.stringify([BOOT_DIGEST_VERSION, [...wanted].sort(), rawPattern.source])).digest("hex").slice(0, 16);
  return ledgerRotationDigests(stateDir, (rows) => rows.filter((row) => wanted.has(row.step as string)), { holder, reducerVersion, rawPattern }).rotationRecords;
}
