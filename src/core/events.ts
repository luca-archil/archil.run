/**
 * Session events: what the web UI (terminal, tour, disk panel) is told about a session. They travel in-band on the
 * session's HTTP streams (start, run) and in JSON replies. Command TEXT is never put in an event.
 */
export type SessionEventType =
  | "session_started"
  | "warmup_step"
  | "prompt_ready"
  | "session_ended"
  | "command_finished"
  | "step_completed"
  | "vm_started"
  | "vm_finished"
  | "vm_failed"
  | "disk_attached"
  | "disk_created"
  | "disk_deleted"
  | "disk_stats"
  | "disk_tree"
  | "error";

export interface SessionEvent {
  ts: string;
  session: string;
  type: SessionEventType;
  ms?: number;
  [k: string]: unknown;
}

export type Emit = (type: SessionEventType, fields?: Record<string, unknown>) => void;

export function makeEvent(session: string, type: SessionEventType, fields: Record<string, unknown> = {}): SessionEvent {
  return { ts: new Date().toISOString(), session, type, ...fields };
}
