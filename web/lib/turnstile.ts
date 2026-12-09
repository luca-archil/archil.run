import "server-only";

/**
 * Verify a Cloudflare Turnstile token. Optional: with no secret configured the check is skipped, since sessions
 * already require GitHub sign-in and are capped per user and globally. Set both keys to add the bot check.
 */
export async function verifyTurnstile(token: string | undefined, ip: string | null): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (!token) return false;
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
  const j = (await r.json().catch(() => ({}))) as { success?: boolean };
  return j.success === true;
}
