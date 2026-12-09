import { after } from "next/server";
import { headers } from "next/headers";
import { errorResponse, ndjson, readJson, requireViewer } from "@/lib/api";
import { verifyTurnstile } from "@/lib/turnstile";
import { parseRepo } from "@/src/core/github";
import { AdmissionError, admitSession } from "@/src/core/limits";
import { maybeSweep, startSession } from "@/src/core/serverless/session";
import { ensureTour } from "@/src/core/tour";
import { loadGallery } from "@/src/core/views";

/** A first visit sets the repo up on its disk inside this request (clone + install can take a few minutes). */
export const maxDuration = 800;

/**
 * Start a session. Requires sign-in, and a Turnstile pass when Turnstile is configured; then admission limits.
 * Streams NDJSON events (warm-up steps, disks, prompt_ready with the session ID) until the prompt is ready.
 */
export async function POST(request: Request) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const body = await readJson<{ repo?: string; turnstile?: string; retry?: boolean }>(request);
  if (!body || typeof body.repo !== "string" || body.repo.length > 200) return Response.json({ error: "bad request" }, { status: 400 });

  let ref;
  try {
    ref = parseRepo(body.repo);
  } catch {
    return Response.json({ error: "That isn't a GitHub repo." }, { status: 400 });
  }
  // Busy retries come from a browser that already passed the bot check (tokens are single-use).
  if (!body.retry) {
    const h = await headers();
    const ip = h.get("x-real-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
    if (!(await verifyTurnstile(body.turnstile, ip))) return Response.json({ error: "Bot check failed. Reload and try again." }, { status: 403 });
  }
  try {
    await admitSession(v.id);
  } catch (e) {
    if (e instanceof AdmissionError) return Response.json({ error: e.message, busy: e.busy }, { status: 429 });
    return errorResponse(e);
  }

  const gallery = loadGallery().some((g) => g.repo.toLowerCase() === ref.key);
  after(async () => {
    await ensureTour(ref);
    await maybeSweep();
  });
  return ndjson(async (sink) => {
    await startSession(ref, { user: v.id, gallery }, sink);
  });
}
