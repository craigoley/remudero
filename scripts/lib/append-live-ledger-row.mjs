/**
 * W1-T15596: the live-ledger append for a script that writes without src/lib/ledger.ts. A rotation seals the file it
 * replaces after copying it, so a row that landed after that seal is on the unlinked file and is appended again, as
 * ledger.ts's own writers do. Nothing here waits. The shell form is `ledger_append` in deploy/.
 */
import { closeSync, fstatSync, openSync, readSync, writeFileSync } from "node:fs";

const ROTATION_SEAL_MARK = '"step":"ledger.rotation_sealed"';

/** Append `row`, a newline-terminated line, to the live ledger at `path`. `write` is a test's way into the rename window. */
export function appendLiveLedgerRow(path, row, write = writeFileSync) {
  for (;;) {
    const fd = openSync(path, "a+");
    try {
      write(fd, row);
      const { nlink, size } = fstatSync(fd);
      if (nlink > 0) return;
      const replaced = Buffer.alloc(size);
      readSync(fd, replaced, 0, size, 0);
      const seal = replaced.indexOf(ROTATION_SEAL_MARK);
      if (seal < 0 || replaced.lastIndexOf(row) < seal) return;
    } finally {
      closeSync(fd);
    }
  }
}
