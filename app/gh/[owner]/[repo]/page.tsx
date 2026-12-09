import { after, connection } from "next/server";
import { Suspense } from "react";
import { Workspace } from "@/components/Workspace";
import { getRepo } from "@/lib/data";
import { parseRepo } from "@/src/core/github";
import { maybeRefresh } from "@/src/core/refresh";
import { ensureTour } from "@/src/core/tour";

/** A refresh (new disk for new commits) may run after the page is sent. */
export const maxDuration = 800;

export default function RepoPage({ params }: PageProps<"/gh/[owner]/[repo]">) {
  return (
    <Suspense fallback={<div className="h-[calc(100vh-3.5rem)] animate-pulse bg-ink" />}>
      <RepoWorkspace params={params} />
    </Suspense>
  );
}

async function RepoWorkspace({ params }: { params: PageProps<"/gh/[owner]/[repo]">["params"] }) {
  await connection();
  const { owner, repo } = await params;
  try {
    const ref = parseRepo(`${owner}/${repo}`);
    // Generate the tour and check for new commits after the page is sent.
    after(async () => {
      await ensureTour(ref);
      const r = await maybeRefresh(ref).catch(() => null);
      await r?.work;
    });
    const view = await getRepo(owner, repo);
    return <Workspace owner={owner} repo={repo} initial={view} />;
  } catch {
    return (
      <div className="p-10 text-center text-stone-400">
        Couldn&apos;t load <span className="font-mono">{owner}/{repo}</span>. Check the URL, or try again in a moment.
      </div>
    );
  }
}
