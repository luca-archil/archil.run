import { errorResponse, readJson, requireViewer } from "@/lib/api";
import { queueInput } from "@/src/core/serverless/session";

/** Keystrokes (or a resize) for the command running in this session. */
export async function POST(request: Request, ctx: RouteContext<"/api/session/[id]/input">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  const body = await readJson<{ d?: string; c?: number; r?: number }>(request);
  if (!body) return Response.json({ error: "bad request" }, { status: 400 });
  const item = typeof body.d === "string" ? { d: body.d.slice(0, 16_384) } : Number(body.c) && Number(body.r) ? { c: Number(body.c), r: Number(body.r) } : null;
  if (!item) return Response.json({ error: "bad request" }, { status: 400 });
  try {
    await queueInput(id, v.id, item);
    return Response.json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
