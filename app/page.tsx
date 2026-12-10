import { connection } from "next/server";
import { Suspense } from "react";
import Link from "next/link";
import { ArchilWordmark } from "@/components/ArchilLogo";
import { RunLogo } from "@/components/RunLogo";
import { RepoInput } from "@/components/RepoInput";
import { viewer } from "@/auth";
import { getGallery, getStats, getYourRepos } from "@/lib/data";
import { fmtMs, fmtNum } from "@/lib/format";
import type { GalleryItem, YourRepo } from "@/lib/types";

export default function Home() {
  return (
    <>
      <main className="mx-auto flex max-w-5xl flex-col items-center px-5 pt-16 pb-24">
        <a
          href="https://archil.com"
          target="_blank"
          rel="noreferrer"
          className="mb-6 flex items-center gap-2 rounded-full border border-archil/30 bg-archil-soft px-3 py-1 text-xs text-disk transition-colors hover:border-archil/60"
        >
          <RunLogo size={14} className="size-3.5 rounded-[2px]" />
          Built on Archil disks
        </a>
        <h1 className="text-center text-4xl font-semibold tracking-tight text-cream sm:text-5xl">
          Any GitHub repo.{" "}
          <span className="text-run">A live terminal in a second.</span>
        </h1>
        <p className="mt-4 max-w-xl text-center text-dim">
          Code cloned, dependencies installed. Run the tests, poke around,
          leave. Nothing to install, nothing to clean up.
        </p>
        <div className="mt-10 flex w-full justify-center">
          <RepoInput />
        </div>
        <Suspense
          fallback={<p className="mt-6 h-5 text-sm text-stone-600"> </p>}
        >
          <StatsLine />
        </Suspense>
        <Suspense fallback={null}>
          <YourRepos />
        </Suspense>
        <h2 className="mt-16 self-start text-sm font-medium uppercase tracking-wider text-stone-500">
          Ready to go
        </h2>
        <Suspense fallback={<GallerySkeleton />}>
          <Gallery />
        </Suspense>
      </main>
      <footer className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-5 text-xs text-faint">
        <a
          href="https://archil.com"
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-2 transition-colors hover:text-cream"
        >
          <ArchilWordmark className="h-4 w-auto" />
          <span>Every repo here lives on its own Archil disk.</span>
        </a>
        <a
          href="https://github.com/luca-archil/archil.run"
          target="_blank"
          rel="noreferrer"
          className="transition-colors hover:text-cream"
        >
          Source on GitHub
        </a>
      </footer>
    </>
  );
}

async function StatsLine() {
  await connection();
  const s = await getStats().catch(() => null);
  if (!s || !s.sessions) return null;
  return (
    <p className="mt-6 text-sm text-stone-500">
      {fmtNum(s.sessions)} sessions · median{" "}
      {s.medianWarmPromptMs ? fmtMs(s.medianWarmPromptMs) : "–"} to a prompt ·{" "}
      {fmtMs(s.installMsSaved)} of installs skipped
    </p>
  );
}

/** A short language label: "Rust (cargo)" → "Rust"; recipe stacks by name. */
function languageOf(g: GalleryItem): string {
  const lang = g.serverless.manifest?.language?.split(/[\s(,/]/)[0];
  if (lang) return lang;
  return (
    ({ node: "Node", python: "Python" } as Record<string, string>)[g.stack] ??
    ""
  );
}

async function Gallery() {
  await connection();
  const items = await getGallery().catch(() => []);
  if (!items.length)
    return (
      <p className="mt-4 self-start text-sm text-stone-500">
        The gallery is empty.
      </p>
    );
  return (
    <div className="mt-4 grid w-full gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {items.map((g) => (
        <Link
          key={g.repo}
          href={`/${g.repo}`}
          className="group rounded-lg border border-line bg-card/60 p-4 transition-colors hover:border-disk/40 hover:bg-disk/[0.04]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-sm text-cream">
              {g.repo}
            </span>
            {g.serverless.status === "ready" ? (
              <span className="shrink-0 rounded bg-run/15 px-2 py-0.5 text-[11px] text-run">
                ready in ~2 s
              </span>
            ) : (
              <span className="shrink-0 rounded bg-white/5 px-2 py-0.5 text-[11px] text-stone-400">
                {g.serverless.status === "warming" ? "warming…" : "cold"}
              </span>
            )}
          </div>
          <div className="mt-2 flex items-center gap-1.5 text-xs text-faint">
            <RunLogo size={12} className="size-3 rounded-[2px] opacity-70 transition-opacity group-hover:opacity-100" alt="On an Archil disk" />
            <span className="truncate">{languageOf(g) || "repo"}</span>
          </div>
        </Link>
      ))}
    </div>
  );
}

/** The repos this person opened before (only they see it). Nothing when signed out or new. */
async function YourRepos() {
  await connection();
  const v = await viewer();
  if (!v) return null;
  const items = await getYourRepos(v.id).catch(() => []);
  if (!items.length) return null;
  return (
    <section className="mt-16 w-full" aria-labelledby="your-repos">
      <h2 id="your-repos" className="text-sm font-medium uppercase tracking-wider text-stone-500">
        Your repos
      </h2>
      <div className="mt-4 grid w-full gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((r) => (
          <Link
            key={r.repo}
            href={`/${r.repo}`}
            className="group rounded-lg border border-line bg-card/60 p-4 transition-colors hover:border-disk/40 hover:bg-disk/[0.04]"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-sm text-cream">{r.repo}</span>
              <StateBadge state={r.state} />
            </div>
            <div className="mt-2 flex items-center gap-1.5 text-xs text-faint">
              <span className="truncate">
                {r.language ? `${r.language} · ` : ""}opened {ago(r.lastOpenedAt)}
              </span>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}

function StateBadge({ state }: { state: YourRepo["state"] }) {
  const [label, cls] = {
    ready: ["ready", "bg-run/15 text-run"],
    unbuilt: ["code only", "bg-amber-400/10 text-amber-300"],
    warming: ["setting up…", "bg-white/5 text-stone-400"],
    failed: ["setup failed", "bg-red-500/10 text-red-300"],
    cold: ["cold", "bg-white/5 text-stone-400"],
  }[state];
  return <span className={`shrink-0 rounded px-2 py-0.5 text-[11px] ${cls}`}>{label}</span>;
}

function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function GallerySkeleton() {
  return (
    <div className="mt-4 grid w-full gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 6 }, (_, i) => (
        <div
          key={i}
          className="h-[66px] animate-pulse rounded-lg border border-white/5 bg-white/[0.02]"
        />
      ))}
    </div>
  );
}
