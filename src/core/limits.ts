/** Admission control: kill switch, per-user daily cap and live-session cap, global concurrency. */
import { config, killSwitchOn } from "./config";
import { store } from "./store";

export class AdmissionError extends Error {
  /** busy = try again shortly (the browser retries on its own). */
  constructor(message: string, readonly busy = false) {
    super(message);
  }
}

const day = () => new Date().toISOString().slice(0, 10);
const endOfDay = () => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
};

/** Throws AdmissionError if `user` can't start a session now; otherwise counts it against their daily cap. */
export async function admitSession(user: string) {
  if (await killSwitchOn()) throw new AdmissionError("archil.run is paused right now. Try again later.");
  // "dev" is the local stand-in when GitHub sign-in isn't configured (never in production; see auth.ts).
  const capped = user !== "dev";
  if (capped && (await store.peek(`sess:${user}:${day()}`)) >= config.sessionsPerUserPerDay) {
    throw new AdmissionError(`You've used today's ${config.sessionsPerUserPerDay} sessions. Come back tomorrow!`);
  }
  const live = await store.listLive();
  if (capped && live.filter((s) => s.user === user).length >= config.sessionsPerUserLive) {
    throw new AdmissionError("You already have a session open in another tab. End it first.");
  }
  if (live.length >= config.maxSessions) throw new AdmissionError("archil.run is busy right now.", true);
  if (capped) await store.incr(`sess:${user}:${day()}`, endOfDay());
}
