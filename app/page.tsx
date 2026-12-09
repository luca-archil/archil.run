import { connection } from "next/server";
import { Suspense } from "react";
import Link from "next/link";
import { RepoInput } from "@/components/RepoInput";
import { getGallery, getStats } from "@/lib/data";
import { fmtMs, fmtNum } from "@/lib/format";

export default function Home() {
  return (
    <main className="mx-auto flex max-w-5xl flex-col items-center px-5 pt-20 pb-24">
      <h1 className="text-center text-4xl font-semibold tracking-tight text-white sm:text-5xl">
        Any GitHub repo. <span className="text-run">A live terminal in a second.</span>
      </h1>
      <p className="mt-4 max-w-xl text-center text-zinc-400">
        Code cloned, dependencies installed. Run the tests, poke around, leave. Nothing to install, nothing to clean up.
      </p>
      <div className="mt-10 flex w-full justify-center">
        <RepoInput />
      </div>
      <Suspense fallback={<p className="mt-6 h-5 text-sm text-zinc-600"> </p>}>
        <StatsLine />
      </Suspense>
      <h2 className="mt-16 self-start text-sm font-medium uppercase tracking-wider text-zinc-500">Ready to go</h2>
      <Suspense fallback={<GallerySkeleton />}>
        <Gallery />
      </Suspense>
    </main>
  );
}

async function StatsLine() {
  await connection();
  const s = await getStats().catch(() => null);
  if (!s || !s.sessions) return null;
  return (
    <p className="mt-6 text-sm text-zinc-500">
      {fmtNum(s.sessions)} sessions · median {s.medianWarmPromptMs ? fmtMs(s.medianWarmPromptMs) : "–"} to a prompt · {fmtMs(s.installMsSaved)} of installs skipped
    </p>
  );
}

async function Gallery() {
  await connection();
  const items = await getGallery().catch(() => []);
  if (!items.length) return <p className="mt-4 self-start text-sm text-zinc-500">The gallery is empty.</p>;
  return (
    <div className="mt-4 grid w-full gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((g) => (
        <Link key={g.repo} href={`/gh/${g.repo}`} className="group rounded-lg border border-white/10 bg-white/[0.02] p-4 hover:border-run/40 hover:bg-run/[0.03]">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-sm text-white">{g.repo}</span>
            {g.serverless.status === "ready" ? (
              <span className="shrink-0 rounded bg-run/15 px-2 py-0.5 text-[11px] text-run">ready in ~2 s</span>
            ) : (
              <span className="shrink-0 rounded bg-white/5 px-2 py-0.5 text-[11px] text-zinc-400">{g.serverless.status === "warming" ? "warming…" : "cold"}</span>
            )}
          </div>
          <div className="mt-3 flex gap-3 text-xs text-zinc-500">
            <span>{g.stack}</span>
            {g.serverless.manifest && <span>{fmtNum(g.serverless.manifest.packageCount)} packages</span>}
            {g.recent && <span className="text-zinc-600">recent</span>}
            <span className="ml-auto font-mono text-zinc-600 group-hover:text-zinc-400">$ {g.test}</span>
          </div>
        </Link>
      ))}
    </div>
  );
}

function GallerySkeleton() {
  return (
    <div className="mt-4 grid w-full gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} className="h-[76px] animate-pulse rounded-lg border border-white/5 bg-white/[0.02]" />
      ))}
    </div>
  );
}
