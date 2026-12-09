import { errorResponse, requireViewer } from "@/lib/api";
import { installLog } from "@/src/core/serverless/session";

export const maxDuration = 60;

/** The tail of the repo's install log (read in a VM from the repo disk, read-only). */
export async function GET(_request: Request, ctx: RouteContext<"/api/session/[id]/install-log">) {
  const v = await requireViewer();
  if (v instanceof Response) return v;
  const { id } = await ctx.params;
  try {
    return Response.json(await installLog(id, v.id));
  } catch (e) {
    return errorResponse(e);
  }
}
