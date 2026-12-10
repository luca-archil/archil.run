import { ndjson, readJson, requireViewer } from "@/lib/api";
import { ask, askAvailable, askLimits } from "@/src/core/serverless/assistant";

/** A question can take a few Claude turns and up to a few 90 s commands. */
export const maxDuration = 800;

/** Ask Claude about the repo. Streams NDJSON: {t:"bot"} assistant lines, plus terminal bytes and events for its commands. */
export async function POST(request: Request, ctx: RouteContext<"/api/session/[id]/ask">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  const body = await readJson<{ question?: unknown; history?: unknown; cols?: unknown; rows?: unknown }>(request);
  const question = typeof body?.question === "string" ? body.question.trim() : "";
  if (!question || question.length > 2000) return Response.json({ error: "bad request" }, { status: 400 });
  const history = (Array.isArray(body?.history) ? body.history : [])
    .filter((h): h is { q: string; a: string } => !!h && typeof h.q === "string" && typeof h.a === "string")
    .slice(-4);
  return ndjson((sink) => ask(id, v.id, { question, history, cols: Number(body?.cols) || 120, rows: Number(body?.rows) || 32 }, { ...sink, bot: sink.bot! }, request.signal));
}

/** Whether Ask Claude is on, and its per-session limit (for the panel). */
export async function GET() {
  return Response.json({ available: askAvailable(), perSession: askLimits.perSession });
}
