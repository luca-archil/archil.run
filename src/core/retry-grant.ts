/**
 * Bot-check gate for starting a session. Turnstile tokens are single-use, so a browser that passed the check and
 * was then turned away as "busy" can't send a fresh token on its automatic retries. Instead the server stores a
 * retry grant for that viewer and repo; only a retry that claims that grant may skip Turnstile. The client's
 * `retry` flag alone never does.
 *
 * Storage: two keys per viewer and repo, so nothing piles up on the state disk.
 * - `retrygrant:` the current grant {id, until, exp}. Every busy answer to a request that passed the gate (Turnstile,
 *   or a claimed grant) writes a new one with a new id.
 * - `retryclaim:` a lock (`set nx`, which picks one winner across instances) naming the grant id it consumed.
 *
 * Single use: a retry reads the grant, takes the claim lock, then re-reads the grant. It passes only if the grant
 * still has the same id. The claim is held until that grant would have expired, so the grant is dead once claimed.
 * Whoever writes a new grant then releases the claim, so the new grant can be claimed. A stale reader that takes the
 * released lock for an old id fails the re-read, and releases the lock again.
 *
 * Final answers (admitted, or refused for good) don't touch the grant, which may belong to another of the viewer's
 * requests. A claimed grant is dead anyway, and an unclaimed one expires within RETRY_GRANT_SEC.
 *
 * Lifetime: each grant lives RETRY_GRANT_SEC (idle limit). A chain of busy retries ends RETRY_WINDOW_SEC after the
 * Turnstile pass that started it (absolute limit), and after that the viewer reloads.
 * The claim happens before admission charges the daily quota. Grant I/O errors throw, and the route answers with JSON.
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
  /** When this grant expires (ms). */
  exp: number;
}
const grantKey = (user: string, repo: string) => `retrygrant:${user}:${repo}`;
const claimKey = (user: string, repo: string) => `retryclaim:${user}:${repo}`;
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
  const until = (a.retry ? await claimGrant(db, a.user, a.repo, now) : null) ?? ((await a.verify()) ? now() + RETRY_WINDOW_SEC * 1000 : null);
  if (until === null) return { t: "bot_check_failed" };
  try {
    await a.admit();
  } catch (e) {
    if (!(e instanceof AdmissionError)) throw e;
    if (e.busy) await issueGrant(db, a.user, a.repo, until, now());
    return { t: "refused", error: e };
  }
  return { t: "admitted" };
}

/** Claim the current grant: the end of its retry window, or null if there's none or another request got it. */
async function claimGrant(db: GrantKV, user: string, repo: string, now: () => number): Promise<number | null> {
  const g = await db.get<Grant>(grantKey(user, repo));
  if (!g || g.until <= now() || g.exp <= now()) return null;
  // Hold the claim until this grant would have expired anyway (+1 s), so it can't be claimed twice.
  const holdSec = Math.ceil((g.exp - now()) / 1000) + 1;
  if (!(await db.set(claimKey(user, repo), g.id, { nx: true, exSec: holdSec }))) return null;
  if ((await db.get<Grant>(grantKey(user, repo)))?.id === g.id) return g.until;
  await db.del(claimKey(user, repo)); // we read an old grant: let the current one be claimed
  return null;
}

/** Busy answer: a new grant (new id) for the same retry window, then release the claim so it can be taken. */
async function issueGrant(db: GrantKV, user: string, repo: string, until: number, now: number) {
  const sec = Math.min(RETRY_GRANT_SEC, Math.floor((until - now) / 1000));
  if (sec <= 0) return;
  await db.set(grantKey(user, repo), { id: newId(), until, exp: now + sec * 1000 } satisfies Grant, { exSec: sec });
  await db.del(claimKey(user, repo));
}
