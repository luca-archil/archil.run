/** Admission control (SPEC §7): kill switch, per-user daily cap, global concurrency (with a queue position). */
import { randomBytes } from "node:crypto";
import { config } from "../core/config.js";
import { liveSessions } from "../core/session.js";
import { store } from "../core/store.js";

export class AdmissionError extends Error {
  constructor(message: string, readonly queue?: { position: number; etaSec: number; ticket: string }) {
    super(message);
  }
}

const day = () => new Date().toISOString().slice(0, 10);
const endOfDay = () => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
};

/** Waiting visitors, in order. The browser polls with its ticket until admitted. */
const queue: { ticket: string; at: number }[] = [];

export function queuePosition(ticket: string): number {
  return queue.findIndex((q) => q.ticket === ticket) + 1;
}

/**
 * `ticket` is only ever one the orchestrator issued in a previous 429 (retries skip Turnstile, so
 * unknown tickets are rejected rather than queued).
 */
export function admitSession(user: string, ticket?: string, mode: "machine" | "serverless" = "machine") {
  if (config.killSwitch) throw new AdmissionError("archil.run is paused right now. Try again later.");
  // "system:*" users come only from our own tooling via the internal (secret-gated) API.
  const capped = user !== "anon" && !user.startsWith("system:");
  if (capped && store.peek(`sess:${user}:${day()}`) >= config.sessionsPerUserPerDay) {
    throw new AdmissionError(`You've used today's ${config.sessionsPerUserPerDay} sessions. Come back tomorrow!`);
  }
  // Drop stale tickets (browser gave up).
  const now = Date.now();
  while (queue.length && now - queue[0].at > 120_000) queue.shift();

  const live = liveSessions().filter((s) => s.mode === mode).length;
  const cap = mode === "serverless" ? config.maxServerlessSessions : config.maxConcurrentSessions;
  const myPos = ticket ? queuePosition(ticket) : 0;
  if (ticket && !myPos) throw new AdmissionError("Your place in line expired. Reload to try again.");
  const free = cap - live;
  // Admit if a slot is free for us: nobody queued ahead takes it first.
  if (free > 0 && (myPos === 0 ? queue.length < free : myPos <= free)) {
    if (myPos) queue.splice(myPos - 1, 1);
    if (capped) store.incr(`sess:${user}:${day()}`, endOfDay());
    return;
  }
  let pos = myPos;
  let t = ticket;
  if (!pos) {
    t = randomBytes(12).toString("base64url");
    queue.push({ ticket: t, at: now });
    pos = queue.length;
  } else {
    queue[pos - 1].at = now;
  }
  // Rough ETA: sessions average ~8 minutes; one slot frees every (8 min / concurrency).
  const etaSec = Math.round((pos * 480) / Math.max(1, cap));
  throw new AdmissionError("All sandboxes are busy right now.", { position: pos, etaSec, ticket: t! });
}
