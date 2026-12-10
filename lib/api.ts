import "server-only";
/** Helpers shared by the session API routes. */
import { viewer, type Viewer } from "@/auth";
import { UserFacingError } from "@/src/core/github";
import { SessionGoneError, type Sink } from "@/src/core/serverless/session";
import type { SessionEvent } from "@/src/core/events";
import type { AskLine } from "@/src/core/serverless/assistant";

export type Line = { t: "out"; d: string } | { t: "ev"; e: SessionEvent } | { t: "bot"; l: AskLine } | { t: "error"; message: string; status?: number };

/**
 * A streamed response of newline-delimited JSON lines: {t:"out",d} terminal bytes, {t:"ev",e} session events.
 * `work` writes to the sink; the stream closes when it settles.
 */
export function ndjson(work: (sink: Sink) => Promise<void>): Response {
  const enc = new TextEncoder();
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      const write = (l: Line) => {
        if (closed) return;
        try {
          ctrl.enqueue(enc.encode(JSON.stringify(l) + "\n"));
        } catch {
          closed = true;
        }
      };
      try {
        await work({ ev: (e) => write({ t: "ev", e }), out: (d) => write({ t: "out", d }), bot: (l) => write({ t: "bot", l }) });
      } catch (e) {
        const gone = e instanceof SessionGoneError;
        if (gone && e.ended) write({ t: "ev", e: e.ended });
        write({ t: "error", message: e instanceof UserFacingError ? e.message : "Something went wrong.", status: gone ? 410 : undefined });
        if (!(e instanceof UserFacingError)) console.error(e);
      } finally {
        closed = true;
        try {
          ctrl.close();
        } catch {
          /* already closed */
        }
      }
    },
    cancel() {
      closed = true;
    },
  });
  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" },
  });
}

/** The signed-in viewer, or a 401 response. */
export async function requireViewer(): Promise<Viewer | Response> {
  const v = await viewer();
  return v ?? Response.json({ error: "Sign in with GitHub to start a session.", signIn: true }, { status: 401 });
}

/** JSON error response for a thrown error (user-facing messages pass through; others are logged). */
export function errorResponse(e: unknown): Response {
  if (e instanceof SessionGoneError) return Response.json({ error: e.message, ended: e.ended ?? null }, { status: 410 });
  if (e instanceof UserFacingError) return Response.json({ error: e.message }, { status: 400 });
  console.error(e);
  return Response.json({ error: "Something went wrong." }, { status: 500 });
}

export async function readJson<T>(req: Request, max = 32_768): Promise<T | null> {
  const text = await req.text();
  if (text.length > max) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}
