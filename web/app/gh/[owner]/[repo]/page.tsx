import { Suspense } from "react";
import { Workspace } from "@/components/Workspace";
import { getRepo } from "@/lib/orchestrator";

export default function RepoPage({ params }: PageProps<"/gh/[owner]/[repo]">) {
  return (
    <Suspense fallback={<div className="h-[calc(100vh-3.5rem)] animate-pulse bg-ink" />}>
      <RepoWorkspace params={params} />
    </Suspense>
  );
}

async function RepoWorkspace({ params }: { params: PageProps<"/gh/[owner]/[repo]">["params"] }) {
  const { owner, repo } = await params;
  try {
    const view = await getRepo(owner, repo);
    return <Workspace owner={owner} repo={repo} initial={view} />;
  } catch {
    return (
      <div className="p-10 text-center text-zinc-400">
        Couldn&apos;t load <span className="font-mono">{owner}/{repo}</span>. Check the URL, or try again in a moment.
      </div>
    );
  }
}
