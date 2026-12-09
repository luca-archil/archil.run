import { headers } from "next/headers";
import { viewer } from "@/auth";
import { internal, publicWsBase } from "@/lib/orchestrator";
import { verifyTurnstile } from "@/lib/turnstile";

/**
 * Start a session: requires sign-in, and a Turnstile pass when Turnstile is configured. The orchestrator enforces the kill switch,
 * per-user daily cap, and global concurrency (returns 429 + queue position).
 */
export async function POST(request: Request) {
  const v = await viewer();
  if (!v) return Response.json({ error: "Sign in with GitHub to start a session.", signIn: true }, { status: 401 });

  let body: { repo?: string; cols?: number; rows?: number; ticket?: string; turnstile?: string; mode?: string };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad request" }, { status: 400 });
  }
  if (typeof body.repo !== "string" || body.repo.length > 200) return Response.json({ error: "bad repo" }, { status: 400 });

  // Queue retries carry an orchestrator-issued ticket (validated there); only first attempts need Turnstile.
  if (!body.ticket) {
    const h = await headers();
    const ip = h.get("cf-connecting-ip") ?? h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
    if (!(await verifyTurnstile(body.turnstile, ip))) return Response.json({ error: "Bot check failed. Reload and try again." }, { status: 403 });
  }

  const r = await internal("/internal/sessions", {
    method: "POST",
    body: {
      repo: body.repo,
      user: v.id,
      cols: body.cols,
      rows: body.rows,
      mode: body.mode === "machine" ? "machine" : "serverless",
      ticket: typeof body.ticket === "string" ? body.ticket.slice(0, 64) : undefined,
    },
  });
  if (r.status !== 200) return Response.json(r.body, { status: r.status });
  const { sessionId, token } = r.body as { sessionId: string; token: string };
  return Response.json({
    sessionId,
    wsUrl: `${publicWsBase()}/ws/sessions/${sessionId}?token=${encodeURIComponent(token)}`,
  });
}
