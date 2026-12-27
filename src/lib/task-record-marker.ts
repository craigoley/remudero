import type { TaskRecordContract } from "./task-record-context.js";

export function taskRecordMarker(
  recordPath: string | undefined,
  contract: TaskRecordContract | undefined,
): { task_record: "present" | "absent" } {
  return { task_record: recordPath || contract ? "present" : "absent" };
}
