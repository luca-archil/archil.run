/**
 * Bot-check gate for starting a session. Turnstile tokens are single-use, so a browser that passed the check and
 * was then turned away as "busy" can't send a fresh token on its automatic retries. Instead the server stores a
 * retry grant for that viewer and repo; only a retry that claims that grant may skip Turnstile. The client's
 * `retry` flag alone never does.
 *
 * Lifecycle:
 * - Issued only on a busy answer to a request that passed the gate (Turnstile, or a claimed grant).
 * - Single use: a retry claims the grant's id with `set nx` (the KV's lock, which picks one winner across
 *   instances), so concurrent retries on one grant get one pass; the others fall back to Turnstile.
 * - Each grant expires RETRY_GRANT_SEC after it was issued (idle limit), and a chain of busy retries ends
 *   RETRY_WINDOW_SEC after the Turnstile pass that started it (absolute limit); after that the viewer reloads.
 * - Dropped (best effort) on any final admission answer. A claimed grant is dead even if that drop fails.
 * - The claim happens before admission charges the daily quota; grant I/O errors throw (the route answers JSON).
 */
import { kv, type KV } from "./kv";
import { AdmissionError } from "./limits";

/** Idle limit: covers the browser's 5 s busy-retry loop with room to spare. */
export const RETRY_GRANT_SEC = 120;
/** Absolute limit on one chain of busy retries after a Turnstile pass. */
export const RETRY_WINDOW_SEC = 600;

type GrantKV = Pick<KV, "get" | "set" | "del">;
interface Grant {
  id: string;
  /** End of the retry window (ms). */
  until: number;
}
const grantKey = (user: string, repo: string) => `retrygrant:${user}:${repo}`;
const claimKey = (user: string, repo: string, id: string) => `retryclaim:${user}:${repo}:${id}`;
const newId = () => crypto.randomUUID();

export type GateResult = { t: "bot_check_failed" } | { t: "refused"; error: AdmissionError } | { t: "admitted" };

/**
 * Bot check, then admission. `verify` checks Turnstile; `admit` charges the daily quota (admitSession).
 * Throws on grant storage errors and on non-admission errors from `admit`.
 */
export async function gateSession(a: {
  user: string;
  repo: string;
  retry: boolean;
  verify: () => Promise<boolean>;
  admit: () => Promise<void>;
  db?: GrantKV;
  now?: () => number;
}): Promise<GateResult> {
  const db = a.db ?? kv();
  const now = a.now ?? Date.now;
  const until = await passBotCheck(db, a.user, a.repo, a.retry, a.verify, now);
  if (until === null) return { t: "bot_check_failed" };
  try {
    await a.admit();
  } catch (e) {
    if (!(e instanceof AdmissionError)) throw e;
    if (e.busy) await issueGrant(db, a.user, a.repo, until, now());
    else await dropGrant(db, a.user, a.repo);
    return { t: "refused", error: e };
  }
  await dropGrant(db, a.user, a.repo);
  return { t: "admitted" };
}

/** The end of the retry window this request may continue, or null if it failed the bot check. */
async function passBotCheck(db: GrantKV, user: string, repo: string, retry: boolean, verify: () => Promise<boolean>, now: () => number) {
  if (retry) {
    const g = await db.get<Grant>(grantKey(user, repo));
    const left = g ? g.until - now() : 0;
    if (g && left > 0 && (await db.set(claimKey(user, repo, g.id), 1, { nx: true, exSec: Math.ceil(left / 1000) }))) return g.until;
  }
  return (await verify()) ? now() + RETRY_WINDOW_SEC * 1000 : null;
}

async function issueGrant(db: GrantKV, user: string, repo: string, until: number, now: number) {
  const left = Math.min(RETRY_GRANT_SEC, Math.floor((until - now) / 1000));
  if (left > 0) await db.set(grantKey(user, repo), { id: newId(), until } satisfies Grant, { exSec: left });
}

/** Tidy-up only (a claimed grant can't be reused), so a storage error here must not fail an admitted session. */
async function dropGrant(db: GrantKV, user: string, repo: string) {
  await db.del(grantKey(user, repo)).catch(() => {});
}
