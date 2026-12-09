import { ndjson, readJson, requireViewer } from "@/lib/api";
import { runCommand } from "@/src/core/serverless/session";

/** A command may run for up to 280 s, then its VM saves the visitor's changes. */
export const maxDuration = 330;

/** Run one command in a fresh VM. Streams NDJSON: terminal bytes and session events. */
export async function POST(request: Request, ctx: RouteContext<"/api/session/[id]/run">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  const body = await readJson<{ command?: string; cols?: number; rows?: number }>(request);
  if (!body || typeof body.command !== "string" || !body.command.trim() || body.command.length > 16_384) return Response.json({ error: "bad request" }, { status: 400 });
  return ndjson((sink) => runCommand(id, v.id, body.command!, { cols: Number(body.cols), rows: Number(body.rows) }, sink, request.signal));
}
