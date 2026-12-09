/**
 * Short-lived HMAC tokens that let a browser attach to one session's WebSocket. The web app (which
 * checks sign-in, Turnstile, limits) asks the orchestrator to start a session using ORCHESTRATOR_SECRET,
 * then hands the browser a token for that session only.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const secret = () => {
  const s = process.env.ORCHESTRATOR_SECRET;
  if (!s || s.length < 32) throw new Error("ORCHESTRATOR_SECRET must be set (32+ chars)");
  return s;
};

export function signSessionToken(sessionId: string, ttlSec = 3600): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const body = `${sessionId}.${exp}`;
  const mac = createHmac("sha256", secret()).update(body).digest("base64url");
  return `${body}.${mac}`;
}

export function verifySessionToken(token: string, sessionId: string): boolean {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [sid, expStr, mac] = parts;
  if (sid !== sessionId) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const want = createHmac("sha256", secret()).update(`${sid}.${expStr}`).digest();
  const got = Buffer.from(mac, "base64url");
  return got.length === want.length && timingSafeEqual(got, want);
}

export function checkInternalSecret(header: string | undefined): boolean {
  if (!header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(secret());
  return a.length === b.length && timingSafeEqual(a, b);
}
