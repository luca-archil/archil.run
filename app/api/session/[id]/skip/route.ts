import { errorResponse, readJson, requireViewer } from "@/lib/api";
import { skipStep } from "@/src/core/serverless/session";

export async function POST(request: Request, ctx: RouteContext<"/api/session/[id]/skip">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  const body = await readJson<{ step?: string }>(request);
  if (typeof body?.step !== "string") return Response.json({ error: "bad request" }, { status: 400 });
  try {
    const ev = await skipStep(id, v.id, body.step.slice(0, 100));
    return Response.json({ events: ev ? [ev] : [] });
  } catch (e) {
    return errorResponse(e);
  }
}
