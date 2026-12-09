import { getRepo } from "@/lib/orchestrator";

export async function GET(_req: Request, ctx: RouteContext<"/api/repo/[owner]/[repo]">) {
  const { owner, repo } = await ctx.params;
  try {
    return Response.json(await getRepo(owner, repo));
  } catch (e) {
    return Response.json({ error: (e as Error).message }, { status: 502 });
  }
}
