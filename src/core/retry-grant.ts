/**
 * Bot-check gate for starting a session. Turnstile tokens are single-use, so a browser that passed the check and
 * was then turned away as "busy" can't send a fresh token on its automatic retries. Instead the server records a
 * short-lived retry grant for that viewer and repo; only a retry backed by that grant may skip Turnstile.
 * The client's `retry` flag alone never does.
 */
import { kv, type KV } from "./kv";

/** Long enough to cover the browser's 5 s busy-retry loop; renewed on each busy answer. */
export const RETRY_GRANT_SEC = 120;

type GrantKV = Pick<KV, "get" | "set" | "del">;
const grantKey = (user: string, repo: string) => `retrygrant:${user}:${repo}`;

/**
 * Whether this request passes the bot check: a retry with a live server-issued grant for this viewer and repo,
 * or else a Turnstile pass (`verify`).
 */
export async function passBotCheck(
  a: { user: string; repo: string; retry: boolean; verify: () => Promise<boolean> },
  db: GrantKV = kv(),
): Promise<boolean> {
  if (a.retry && (await db.get(grantKey(a.user, a.repo)))) return true;
  return a.verify();
}

/** Let this viewer retry this repo without a new Turnstile token for a little while (they just passed the check). */
export async function grantRetry(user: string, repo: string, db: GrantKV = kv()): Promise<void> {
  await db.set(grantKey(user, repo), 1, { exSec: RETRY_GRANT_SEC });
}

/** Drop the grant once the session is admitted (or turned away for good). */
export async function clearRetry(user: string, repo: string, db: GrantKV = kv()): Promise<void> {
  await db.del(grantKey(user, repo));
}
