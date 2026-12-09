import { connection } from "next/server";
import { Suspense } from "react";
import { getStats } from "@/lib/data";
import { fmtMs, fmtNum } from "@/lib/format";

export default function StatsPage() {
  return (
    <main className="mx-auto max-w-4xl px-5 py-16">
      <h1 className="text-2xl font-semibold text-white">Stats</h1>
      <p className="mt-1 text-sm text-stone-500">Live numbers from real sessions.</p>
      <Suspense fallback={<div className="mt-8 h-40 animate-pulse rounded-lg bg-white/[0.02]" />}>
        <StatsGrid />
      </Suspense>
    </main>
  );
}

async function StatsGrid() {
  await connection();
  const s = await getStats().catch(() => null);
  if (!s) return <p className="mt-8 text-stone-400">Stats are unavailable right now.</p>;
  const cards = [
    ["Median time to first prompt (warm)", s.medianWarmPromptMs ? fmtMs(s.medianWarmPromptMs) : "–"],
    ["Median time to first prompt (cold, incl. warm-up)", s.medianColdPromptMs ? fmtMs(s.medianColdPromptMs) : "–"],
    ["Install time saved", fmtMs(s.installMsSaved)],
    ["Sessions", fmtNum(s.sessions)],
    ["Repos warmed", fmtNum(s.warmups)],
    ["Live right now", fmtNum(s.liveSessions)],
  ];
  return (
    <div className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {cards.map(([k, v]) => (
        <div key={k} className="rounded-lg border border-white/10 bg-white/[0.02] p-5">
          <div className="text-xs text-stone-500">{k}</div>
          <div className="mt-2 font-mono text-2xl text-white">{v}</div>
        </div>
      ))}
    </div>
  );
}
