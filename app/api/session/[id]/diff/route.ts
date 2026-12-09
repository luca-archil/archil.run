import { errorResponse, requireViewer } from "@/lib/api";
import { diff } from "@/src/core/serverless/session";

export const maxDuration = 60;

/** The diff of one changed file (read in a VM from the visitor's disk). */
export async function GET(request: Request, ctx: RouteContext<"/api/session/[id]/diff">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  const path = new URL(request.url).searchParams.get("path");
  if (!path || path.length > 1024) return Response.json({ error: "bad request" }, { status: 400 });
  try {
    return Response.json(await diff(id, v.id, path));
  } catch (e) {
    return errorResponse(e);
  }
}
