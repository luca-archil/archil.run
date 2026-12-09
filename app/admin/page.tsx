import { Suspense } from "react";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { isAdmin, viewer } from "@/auth";
import { getAdmin } from "@/lib/data";
import { fmtBytes } from "@/lib/format";
import { setKillSwitch } from "./actions";

export default function AdminPage() {
  return (
    <main className="mx-auto max-w-6xl px-5 py-10">
      <h1 className="text-2xl font-semibold text-white">Admin</h1>
      <Suspense fallback={<div className="mt-8 h-64 animate-pulse rounded-lg bg-white/[0.02]" />}>
        <AdminBody />
      </Suspense>
    </main>
  );
}

async function AdminBody() {
  await connection(); // always per-request: admin data and auth must never be prerendered
  if (!isAdmin(await viewer())) notFound();
  const a = await getAdmin();
  const storageUsd = a.repos.reduce((s, x) => s + x.estStorageUsdMonth, 0);
  return (
    <>
      <section className={`mt-6 flex flex-wrap items-center gap-4 rounded-lg border p-4 ${a.killSwitch ? "border-red-500/40 bg-red-500/10" : "border-white/10 bg-white/[0.02]"}`}>
        <div>
          <div className="text-sm text-white">Kill switch: {a.killSwitch ? "ON (no new sessions or warm-ups)" : "off"}</div>
          <div className="text-xs text-stone-500">Egress policy: {a.egress}. State: {a.store}. Runtime toggle; KILL_SWITCH in env is the default.</div>
        </div>
        <form className="ml-auto flex gap-2" action={setKillSwitch.bind(null, !a.killSwitch, false)}>
          <button className={`rounded px-3 py-1.5 text-sm ${a.killSwitch ? "bg-white/10 text-white" : "bg-red-500 text-white"}`}>{a.killSwitch ? "Turn off" : "Stop new sessions"}</button>
        </form>
        {!a.killSwitch && (
          <form action={setKillSwitch.bind(null, true, true)}>
            <button className="rounded border border-red-500/50 px-3 py-1.5 text-sm text-red-300">Stop + end all live</button>
          </form>
        )}
      </section>

      <div className="mt-6 grid gap-3 sm:grid-cols-4">
        {[
          ["Sessions today", a.today.sessions],
          ["Warm-ups today", `${a.today.warmups} / ${a.limits.warmupsPerDay}`],
          ["Commands today", a.today.commands],
          ["Est. exec cost today", `$${a.today.estExecUsd.toFixed(3)}`],
          ["Live sessions", `${a.live.length} / ${a.limits.maxSessions}`],
          ["Our live disks", a.ownedLiveDisks.length],
          ["Repo disks", a.repos.length],
          ["Est. storage / month", `$${storageUsd.toFixed(2)}`],
        ].map(([k, v]) => (
          <div key={String(k)} className="rounded-lg border border-white/10 bg-white/[0.02] p-4">
            <div className="text-xs text-stone-500">{k}</div>
            <div className="mt-1 font-mono text-xl text-white">{v}</div>
          </div>
        ))}
      </div>

      <h2 className="mt-10 text-sm uppercase tracking-wider text-stone-500">Live sessions</h2>
      <Table head={["Session", "Repo", "User", "Their disk", "Age", "Commands"]} rows={a.live.map((s) => [s.id, s.repo, s.user, s.disk ?? "–", `${Math.round(s.ageSec / 60)} min`, s.commands])} />

      <h2 className="mt-10 text-sm uppercase tracking-wider text-stone-500">Repos</h2>
      <Table
        head={["Repo", "Disk", "Status", "Size", "Storage $/mo", "Last visit", "Retired disks"]}
        rows={a.repos.map((x) => [x.key, x.disk ?? "–", x.status, fmtBytes(x.sizeBytes), `$${x.estStorageUsdMonth.toFixed(3)}`, x.lastVisitAt ? new Date(x.lastVisitAt).toLocaleString() : "–", x.retiredDisks])}
      />

      <h2 className="mt-10 text-sm uppercase tracking-wider text-stone-500">Disks created by archil.run (live)</h2>
      <p className="mt-1 text-xs text-stone-500">Only disks recorded at creation by this app. Nothing else in the workspace is listed or touched.</p>
      <Table head={["Name", "Role", "Repo", "Created"]} rows={a.ownedLiveDisks.map((o) => [o.name, o.role, o.repo, new Date(o.createdAt).toLocaleString()])} />
    </>
  );
}

function Table({ head, rows }: { head: string[]; rows: (string | number)[][] }) {
  if (!rows.length) return <p className="mt-3 text-sm text-stone-500">None.</p>;
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-white/10">
      <table className="w-full text-left text-sm">
        <thead className="bg-white/[0.03] text-xs text-stone-500">
          <tr>{head.map((h) => <th key={h} className="px-3 py-2 font-normal">{h}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-white/5">
              {r.map((c, j) => <td key={j} className="px-3 py-2 font-mono text-xs text-stone-300">{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
