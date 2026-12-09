import { errorResponse, requireViewer } from "@/lib/api";
import { endSession, loadSession } from "@/src/core/serverless/session";

export const maxDuration = 60;

/** End the session (also sent with sendBeacon when the tab closes). Returns the session_ended event. */
export async function POST(request: Request, ctx: RouteContext<"/api/session/[id]/end">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  const reason = new URL(request.url).searchParams.get("reason") === "disconnect" ? "disconnect" : "user";
  try {
    await loadSession(id, v.id);
    return Response.json({ events: await endSession(id, reason) });
  } catch (e) {
    return errorResponse(e);
  }
}
