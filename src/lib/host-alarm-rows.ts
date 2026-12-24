/**
 * lib/host-alarm-rows.ts — W1-T18008: the host-resource garden's two alarm histories, each read from the ledger union.
 * They live outside host-resource-gardener.ts because the ledger-step census counts a reader only outside its writer's file.
 */
import {
  ACR_LOGIN_CLEARED_STEP, ACR_LOGIN_CLEAR_FAILED_STEP, ACR_LOGIN_FAILED_STEP,
  BACKUP_CLEARED_STEP, BACKUP_CLEAR_FAILED_STEP, BACKUP_FAILED_STEP, type HostResourcePorts,
} from "./host-resource-gardener.js";
import { ledgerLineDigests, readLedgerUnionRawLinesAsync } from "./ledger-union.js";

/** The production {@link HostResourcePorts.readBackupRows} and {@link HostResourcePorts.readAcrLoginRows}. W1-T18008: a
 *  garden pass is a fresh child, so each archive's alarm rows are kept beside the ledger. */
export function hostAlarmRowReaders(stateDir: string): Required<Pick<HostResourcePorts, "readBackupRows" | "readAcrLoginRows">> {
  const kept = (holder: string, steps: readonly string[]) => ledgerLineDigests(stateDir, { holder, version: "1", steps });
  return {
    readBackupRows: (since) => readLedgerUnionRawLinesAsync(stateDir, {
      step: [BACKUP_FAILED_STEP, BACKUP_CLEARED_STEP, BACKUP_CLEAR_FAILED_STEP], since, refuseIncomplete: true,
      rotationLines: kept("backup-alarm", [BACKUP_FAILED_STEP, BACKUP_CLEARED_STEP, BACKUP_CLEAR_FAILED_STEP]),
    }),
    readAcrLoginRows: (since) => readLedgerUnionRawLinesAsync(stateDir, {
      step: [ACR_LOGIN_FAILED_STEP, ACR_LOGIN_CLEARED_STEP, ACR_LOGIN_CLEAR_FAILED_STEP], since, refuseIncomplete: true,
      rotationLines: kept("acr-login-alarm", [ACR_LOGIN_FAILED_STEP, ACR_LOGIN_CLEARED_STEP, ACR_LOGIN_CLEAR_FAILED_STEP]),
    }),
  };
}
