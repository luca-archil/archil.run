/**
 * Session event stream (SPEC §3 rule 2, §4). One channel per session; the MVP UI (stats panel, timer)
 * and later Learn mode subscribe to it. Events are also appended to .data/events/<session>.jsonl.
 * Command TEXT is never put in an event (SPEC §6); Learn mode will read it live, in memory only.
 */
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

export type SessionEventType =
  // lifecycle
  | "session_started"
  | "queued"
  | "warmup_step"
  | "branch_created"
  | "sandbox_booted"
  | "sandbox_started"
  | "prompt_ready"
  | "sandbox_stopped"
  | "session_ended"
  // commands
  | "command_finished"
  // archil operations run by the user or a tutorial (Learn mode)
  | "checkout"
  | "checkin"
  | "sync"
  | "invalidate_cache"
  | "checkpoint_created"
  // guided tour (step ids/titles only, never command text)
  | "tour_ready"
  | "step_completed"
  // serverless mode: one VM per command, named disks
  | "vm_started"
  | "vm_finished"
  | "vm_failed"
  | "disk_attached"
  | "disk_created"
  | "disk_deleted"
  // sampled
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

const logDir = join(config.dataDir, "events");
mkdirSync(logDir, { recursive: true });

export class SessionEvents extends EventEmitter {
  readonly history: SessionEvent[] = [];
  constructor(readonly session: string) {
    super();
    this.setMaxListeners(50);
  }

  emitEvent(type: SessionEventType, fields: Record<string, unknown> = {}): SessionEvent {
    const ev: SessionEvent = { ts: new Date().toISOString(), session: this.session, type, ...fields };
    this.history.push(ev);
    if (this.history.length > 500) this.history.shift();
    try {
      appendFileSync(join(logDir, `${this.session}.jsonl`), JSON.stringify(ev) + "\n");
    } catch {
      /* logging must never break a session */
    }
    this.emit("event", ev);
    return ev;
  }

  /** Subscribe; replays history first so late subscribers (e.g. the browser) see the whole story. */
  subscribe(fn: (ev: SessionEvent) => void): () => void {
    for (const ev of this.history) fn(ev);
    this.on("event", fn);
    return () => this.off("event", fn);
  }
}

export async function timedOp<T>(
  events: SessionEvents,
  type: SessionEventType,
  fn: () => Promise<T>,
  fields: (r: T) => Record<string, unknown> = () => ({}),
): Promise<T> {
  const t0 = performance.now();
  const r = await fn();
  events.emitEvent(type, { ...fields(r), ms: Math.round(performance.now() - t0) });
  return r;
}
