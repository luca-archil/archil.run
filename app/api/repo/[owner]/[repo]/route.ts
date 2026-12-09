import { after } from "next/server";
import { getRepo } from "@/lib/data";
import { parseRepo } from "@/src/core/github";
import { maybeRefresh } from "@/src/core/refresh";
import { ensureTour } from "@/src/core/tour";

/** A refresh (re-clone + install onto a new disk) may run after the response. */
export const maxDuration = 800;

export async function GET(_req: Request, ctx: RouteContext<"/api/repo/[owner]/[repo]">) {
  const { owner, repo } = await ctx.params;
  let ref;
  try {
    ref = parseRepo(`${owner}/${repo}`);
  } catch {
    return Response.json({ error: "not a GitHub repo" }, { status: 400 });
  }
  after(async () => {
    await ensureTour(ref);
    const r = await maybeRefresh(ref).catch(() => null);
    await r?.work;
  });
  return Response.json(await getRepo(owner, repo));
}
