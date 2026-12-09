"use client";

import {
  Activity,
  FileDiff,
  FilePlus2,
  FileX2,
  Folder,
  File as FileIcon,
  GitBranch,
  HardDrive,
  Loader2,
  ScrollText,
  Terminal as TerminalIcon,
  Trash2,
  X,
  CheckCircle2,
  Diamond,
  CircleAlert,
  Cpu,
  Server,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { fmtBytes, fmtMs, fmtNum } from "@/lib/format";

export interface ChangedPath {
  status: string;
  path: string;
}
export interface TreeEntry {
  name: string;
  type: "dir" | "file";
  bytes: number;
  files: number;
}
export type TimelineKind = "warmup" | "branch" | "boot" | "prompt" | "command" | "write" | "step" | "delete" | "error" | "vm" | "disk";
export interface TimelineItem {
  id: number;
  at: number; // ms since the user clicked
  kind: TimelineKind;
  label: string;
  ms?: number;
  bad?: boolean;
}
export interface VmRun {
  n: number;
  kind: string;
  status: "running" | "done" | "failed";
  exit?: number;
  startMs?: number;
  totalMs?: number;
}
export interface DiskState {
  mode: "serverless" | "machine";
  /** Serverless: the visitor's own disk. */
  scratch: { status: "none" | "creating" | "live" | "deleted"; name?: string; ms?: number };
  repoDiskName?: string;
  vms: VmRun[];
  vmTotals: { count: number; ms: number; usd: number };
  golden: {
    status: "cold" | "warming" | "ready" | "failed";
    checkpoint?: string;
    sha?: string;
    sizeBytes?: number;
    fileCount?: number;
    packageCount?: number;
    installMs?: number;
    warmStep?: string;
  };
  fork: { status: "none" | "forking" | "live" | "deleted"; name?: string; ms?: number };
  liveForks: number;
  changed: ChangedPath[];
  changedCount: number;
  tree?: TreeEntry[];
  timeline: TimelineItem[];
}
export type Drawer =
  | { kind: "diff"; path: string; status?: string; text?: string; error?: string; truncated?: boolean }
  | { kind: "log"; text?: string; error?: string };

interface Props {
  disk: DiskState;
  canInspect: boolean;
  drawer: Drawer | null;
  onDiff: (path: string) => void;
  onLog: () => void;
  onCloseDrawer: () => void;
}

const STATUS: Record<string, { label: string; cls: string; Icon: typeof FileDiff }> = {
  "??": { label: "new", cls: "text-run bg-run-soft", Icon: FilePlus2 },
  A: { label: "added", cls: "text-run bg-run-soft", Icon: FilePlus2 },
  M: { label: "modified", cls: "text-warn bg-warn/10", Icon: FileDiff },
  D: { label: "deleted", cls: "text-bad bg-bad/10", Icon: FileX2 },
  R: { label: "renamed", cls: "text-disk bg-disk-soft", Icon: FileDiff },
};
function statusOf(s: string) {
  if (s === "??") return STATUS["??"];
  const c = (s.trim()[0] ?? "M") as keyof typeof STATUS;
  return STATUS[c] ?? STATUS.M;
}

export function DiskPanel({ disk, canInspect, drawer, onDiff, onLog, onCloseDrawer }: Props) {
  const [filter, setFilter] = useState<string | null>(null);
  const changedTop = useMemo(() => new Set(disk.changed.map((c) => c.path.split("/")[0].replace(/\/$/, ""))), [disk.changed]);
  const shown = filter ? disk.changed.filter((c) => c.path === filter || c.path.startsWith(filter + "/")) : disk.changed;

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-2 border-b border-line px-5 py-3.5 text-xs font-medium uppercase tracking-wider text-dim">
        <HardDrive className="size-3.5" aria-hidden />
        Archil disk
        <span className="ml-auto inline-flex items-center gap-1.5 normal-case tracking-normal text-faint">
          <span className={`size-1.5 rounded-full ${live(disk) ? "bg-run motion-safe:animate-pulse" : "bg-line-strong"}`} aria-hidden />
          {statusText(disk)}
        </span>
      </header>

      <div className="thin-scroll flex-1 overflow-y-auto">
        <section className="px-4 pb-2 pt-4" aria-label="Branch diagram">
          {disk.mode === "serverless" ? (
            <ServerlessDiagram disk={disk} canInspect={canInspect} onLog={onLog} />
          ) : (
            <MachineDiagram disk={disk} canInspect={canInspect} onLog={onLog} />
          )}
        </section>

        <SharedBar disk={disk} />

        <Section title="Your changes" icon={GitBranch} right={live(disk) || disk.changedCount ? `${disk.changedCount} file${disk.changedCount === 1 ? "" : "s"}` : undefined}>
          {disk.changed.length === 0 ? (
            <p className="text-[13px] leading-relaxed text-faint">
              {live(disk)
                ? disk.mode === "serverless"
                  ? "Nothing yet. Edit or create a file: it's saved to your disk when the command's VM finishes."
                  : "Nothing yet. Edit or create a file and it shows up here about a second later."
                : disk.mode === "serverless"
                  ? "Changes you make are saved to your own disk, never the shared repo disk."
                  : "Changes you make land in a layer inside your sandbox, never on the shared repo disk."}
            </p>
          ) : (
            <>
              {filter && (
                <button onClick={() => setFilter(null)} className="mb-2 inline-flex cursor-pointer items-center gap-1 rounded bg-muted px-2 py-1 text-xs text-slate-300 hover:text-fg">
                  in {filter}/ <X className="size-3" aria-hidden />
                  <span className="sr-only">clear filter</span>
                </button>
              )}
              <ChangedList items={shown} canInspect={canInspect} onDiff={onDiff} />
              {disk.changedCount > disk.changed.length && <p className="mt-2 text-xs text-faint">+{disk.changedCount - disk.changed.length} more</p>}
            </>
          )}
        </Section>

        <Section title="On disk" icon={Folder} right={disk.tree ? fmtBytes(disk.tree.reduce((a, e) => a + e.bytes, 0)) : undefined}>
          {disk.tree ? (
            <FileMap tree={disk.tree} changedTop={changedTop} active={filter} onPick={(n) => setFilter((f) => (f === n || !changedTop.has(n) ? null : n))} />
          ) : (
            <p className="text-[13px] text-faint">{live(disk) ? "Mapping the repo…" : "A map of what's on the repo's disk appears once you're in."}</p>
          )}
        </Section>

        <Section title="Operations" icon={Activity}>
          {disk.timeline.length === 0 ? (
            <p className="text-[13px] text-faint">Every Archil operation for your session is logged here with how long it took.</p>
          ) : (
            <Timeline items={disk.timeline} />
          )}
        </Section>
      </div>

      {drawer && <DrawerView drawer={drawer} onClose={onCloseDrawer} />}
    </div>
  );
}

function live(d: DiskState) {
  return d.mode === "serverless" ? d.scratch.status === "live" : d.fork.status === "live";
}
function statusText(d: DiskState) {
  if (d.mode === "serverless") {
    if (d.vms.some((v) => v.status === "running")) return "VM running";
    return d.scratch.status === "live" ? "idle: no VM running" : d.scratch.status === "deleted" ? "your disk deleted" : d.scratch.status === "creating" ? "creating your disk" : "nothing running";
  }
  return d.fork.status === "live" ? "sandbox running" : d.fork.status === "forking" ? "booting" : d.fork.status === "deleted" ? "sandbox deleted" : "no sandbox yet";
}

// ---------- serverless diagram ----------

function ServerlessDiagram({ disk, canInspect, onLog }: { disk: DiskState; canInspect: boolean; onLog: () => void }) {
  const g = disk.golden;
  const sc = disk.scratch;
  const running = disk.vms.find((v) => v.status === "running");
  const last = running ?? disk.vms.at(-1);
  const repoReady = g.status === "ready";
  const scLive = sc.status === "live";
  const flowing = !!running;
  const repoSub =
    g.status === "warming" ? (g.warmStep ?? "warming up…") : g.status === "failed" ? "warm-up failed" : g.status === "cold" ? "not warmed up yet" : `${fmtBytes(g.sizeBytes ?? 0)} · ${fmtNum(g.fileCount ?? 0)} files`;
  const scSub = sc.status === "none" ? "created when you start" : sc.status === "creating" ? "creating…" : sc.status === "deleted" ? "deleted" : `${fmtMs(sc.ms ?? 0)} to create · ${disk.changedCount} changed`;

  return (
    <div>
      <svg viewBox="0 0 340 206" className="w-full" role="img" aria-label={`Repo disk ${g.status}, your disk ${sc.status}, ${running ? `VM ${running.n} running` : "no VM running"}. ${disk.vmTotals.count} VMs so far.`}>
        {/* mounts: repo disk (read-only) and your disk (read-write) into the current VM */}
        <path
          d="M85 62 C85 98, 150 96, 150 126"
          fill="none"
          stroke="var(--color-disk)"
          strokeOpacity={repoReady ? (flowing ? 0.9 : 0.45) : 0.2}
          strokeWidth={flowing ? 2 : 1.25}
          strokeDasharray={flowing ? "6 5" : "3 5"}
          className={flowing ? "motion-safe:animate-flow" : undefined}
        />
        <path
          d="M255 62 C255 98, 190 96, 190 126"
          fill="none"
          stroke="var(--color-run)"
          strokeOpacity={scLive ? (flowing ? 0.95 : 0.45) : 0.2}
          strokeWidth={flowing ? 2 : 1.25}
          strokeDasharray={flowing ? "6 5" : "3 5"}
          className={flowing ? "motion-safe:animate-flow" : undefined}
        />
        <text x="86" y="100" textAnchor="end" className="fill-disk text-[9px]" fillOpacity={repoReady ? 0.9 : 0.4}>
          read-only
        </text>
        <text x="254" y="100" className="fill-run text-[9px]" fillOpacity={scLive ? 0.9 : 0.4}>
          read-write
        </text>

        {/* repo disk */}
        <rect x="8" y="8" width="154" height="54" rx="8" fill={repoReady ? "var(--color-disk-soft)" : "var(--color-card)"} stroke="var(--color-disk)" strokeOpacity={repoReady ? 0.8 : 0.35} strokeDasharray={g.status === "warming" ? "5 4" : undefined} className={g.status === "warming" ? "motion-safe:animate-pulse" : undefined} />
        <text x="85" y="28" textAnchor="middle" className="fill-fg text-[12px] font-medium">
          Repo disk
        </text>
        <text x="85" y="45" textAnchor="middle" className={`font-mono text-[10px] ${g.status === "failed" ? "fill-bad" : "fill-dim"}`}>
          {repoSub}
        </text>

        {/* your disk */}
        <rect x="178" y="8" width="154" height="54" rx="8" fill={scLive ? "var(--color-run-soft)" : "var(--color-card)"} stroke={scLive || sc.status === "creating" ? "var(--color-run)" : "var(--color-line-strong)"} strokeDasharray={scLive ? undefined : "5 4"} strokeOpacity={sc.status === "deleted" ? 0.4 : 1} />
        <text x="255" y="28" textAnchor="middle" className={`text-[12px] font-medium ${sc.status === "deleted" ? "fill-faint" : "fill-fg"}`}>
          Your disk
        </text>
        <text x="255" y="45" textAnchor="middle" className="fill-dim font-mono text-[10px]">
          {scSub}
        </text>
        {scLive && disk.changedCount > 0 && <circle cx="326" cy="14" r="5" fill="var(--color-run)" />}

        {/* the VM */}
        <rect
          x="90"
          y="126"
          width="160"
          height="60"
          rx="10"
          fill={running ? "var(--color-run-soft)" : "var(--color-card)"}
          stroke={running ? "var(--color-run)" : "var(--color-line-strong)"}
          strokeDasharray={running ? undefined : "5 4"}
          className={running ? "motion-safe:animate-pulse" : undefined}
        />
        <text x="170" y="148" textAnchor="middle" className="fill-fg text-[12px] font-medium">
          {running ? `VM #${running.n}: running` : last ? `VM #${last.n}: gone` : "No VM yet"}
        </text>
        <text x="170" y="166" textAnchor="middle" className="fill-dim font-mono text-[10px]">
          {running
            ? running.startMs != null
              ? `booted in ${fmtMs(running.startMs)}`
              : "booting…"
            : last
              ? `${last.totalMs != null ? fmtMs(last.totalMs) : "–"} · exit ${last.exit ?? "–"} · deleted`
              : "one per command you run"}
        </text>
        <text x="170" y="200" textAnchor="middle" className="fill-faint text-[10px]">
          microVM: boots for one command, then is deleted
        </text>
      </svg>

      <VmStrip disk={disk} />

      <div className="mt-2 flex flex-wrap gap-2">
        <button
          onClick={onLog}
          disabled={!canInspect || !repoReady}
          className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-line px-2.5 text-xs text-slate-300 transition-colors duration-150 hover:border-disk/50 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
          title={canInspect ? "Read the warm-up's install log from the repo disk (in a fresh VM)" : "Start a session to read the install log"}
        >
          <ScrollText className="size-3.5 text-disk" aria-hidden />
          Install log
          {g.installMs ? <span className="font-mono text-faint">{fmtMs(g.installMs)}</span> : null}
        </button>
        {disk.repoDiskName && (
          <span className="inline-flex min-h-8 items-center gap-1.5 rounded-md bg-muted/60 px-2.5 font-mono text-[11px] text-faint" title="This repo's Archil disk (visible in the Archil console)">
            <HardDrive className="size-3" aria-hidden />
            {disk.repoDiskName}
          </span>
        )}
      </div>
    </div>
  );
}

function VmStrip({ disk }: { disk: DiskState }) {
  const t = disk.vmTotals;
  if (!disk.vms.length) {
    return <p className="mt-1 text-center text-[11px] text-faint">Run a command to boot your first VM.</p>;
  }
  return (
    <div className="mt-1 rounded-lg border border-line bg-card/50 p-3">
      <div className="flex flex-wrap gap-1" aria-label={`${t.count} VMs so far`}>
        {disk.vms.slice(-48).map((v) => (
          <span
            key={v.n}
            title={`VM #${v.n} (${v.kind}): ${v.status === "running" ? "running" : `${v.totalMs != null ? fmtMs(v.totalMs) : "–"}, exit ${v.exit ?? "–"}`}`}
            className={`size-3.5 rounded-[3px] ${
              v.status === "running"
                ? "bg-run motion-safe:animate-pulse"
                : v.status === "failed" || (v.exit ?? 0) !== 0
                  ? "bg-bad/60"
                  : v.kind === "command"
                    ? "bg-run/50"
                    : "bg-disk/50"
            }`}
          />
        ))}
      </div>
      <div className="mt-2 flex items-baseline justify-between gap-2 text-[11px]">
        <span className="text-slate-300">
          <span className="font-mono text-fg">{fmtNum(t.count)}</span> VM{t.count === 1 ? "" : "s"} booted ·{" "}
          <span className="font-mono">{fmtMs(t.ms)}</span> of compute
        </span>
        <span className="font-mono text-run" title="Archil list price: $0.05 per 1,000 serverless calls at the default size">
          ≈ ${t.usd < 0.01 ? t.usd.toFixed(4) : t.usd.toFixed(2)}
        </span>
      </div>
      <p className="mt-1 text-[10px] text-faint">
        <span className="mr-2 inline-flex items-center gap-1"><span className="size-2 rounded-[2px] bg-run/50" aria-hidden />your commands</span>
        <span className="mr-2 inline-flex items-center gap-1"><span className="size-2 rounded-[2px] bg-disk/50" aria-hidden />panel lookups (diff, log)</span>
        <span className="inline-flex items-center gap-1"><span className="size-2 rounded-[2px] bg-bad/60" aria-hidden />non-zero exit</span>
      </p>
    </div>
  );
}

// ---------- branch diagram ----------

function MachineDiagram({ disk, canInspect, onLog }: { disk: DiskState; canInspect: boolean; onLog: () => void }) {
  const g = disk.golden;
  const f = disk.fork;
  const ghosts = Math.min(disk.liveForks, 3);
  const repoReady = g.status === "ready";
  const sbLive = f.status === "live";
  const mounted = f.status === "forking" || sbLive;

  const repoSub =
    g.status === "warming" ? (g.warmStep ?? "warming up…") : g.status === "failed" ? "warm-up failed" : g.status === "cold" ? "not warmed up yet" : `${fmtBytes(g.sizeBytes ?? 0)} · ${fmtNum(g.fileCount ?? 0)} files`;

  return (
    <div>
      <svg viewBox="0 0 340 206" className="w-full" role="img" aria-label={describe(disk)}>
        {/* repo disk → your sandbox (read-only mount) */}
        <path
          d="M140 62 C140 96, 95 100, 95 130"
          fill="none"
          stroke="var(--color-disk)"
          strokeOpacity={repoReady ? (sbLive ? 0.9 : 0.45) : 0.2}
          strokeWidth={sbLive ? 2 : 1.25}
          strokeDasharray={mounted ? "6 5" : "3 5"}
          className={sbLive ? "motion-safe:animate-flow" : undefined}
        />
        <text x="104" y="100" textAnchor="end" className="fill-disk text-[9px]" fillOpacity={repoReady ? 0.9 : 0.4}>
          read-only mount
        </text>
        {/* repo disk → other visitors' sandboxes */}
        {Array.from({ length: ghosts }).map((_, i) => {
          const x = 250 + i * 34;
          return <path key={i} d={`M200 62 C200 96, ${x} 100, ${x} 140`} fill="none" stroke="var(--color-disk)" strokeOpacity="0.3" strokeWidth="1" />;
        })}

        {/* repo disk */}
        <rect x="60" y="8" width="220" height="54" rx="8" fill={repoReady ? "var(--color-disk-soft)" : "var(--color-card)"} stroke="var(--color-disk)" strokeOpacity={repoReady ? 0.8 : 0.35} strokeDasharray={g.status === "warming" ? "5 4" : undefined} className={g.status === "warming" ? "motion-safe:animate-pulse" : undefined} />
        <text x="170" y="29" textAnchor="middle" className="fill-fg text-[12px] font-medium">
          Repo disk (shared)
        </text>
        <text x="170" y="46" textAnchor="middle" className={`font-mono text-[10px] ${g.status === "failed" ? "fill-bad" : "fill-dim"}`}>
          {repoSub}
        </text>

        {/* your sandbox */}
        <rect
          x="15"
          y="130"
          width="160"
          height="60"
          rx="10"
          fill={sbLive ? "var(--color-run-soft)" : "var(--color-card)"}
          stroke={mounted ? "var(--color-run)" : "var(--color-line-strong)"}
          strokeDasharray={sbLive ? undefined : "5 4"}
          strokeOpacity={f.status === "deleted" ? 0.4 : 1}
          className={f.status === "forking" ? "motion-safe:animate-pulse" : undefined}
        />
        <text x="95" y="152" textAnchor="middle" className={`text-[12px] font-medium ${f.status === "deleted" ? "fill-faint" : "fill-fg"}`}>
          Your sandbox
        </text>
        <text x="95" y="170" textAnchor="middle" className="fill-dim font-mono text-[10px]">
          {f.status === "none" ? "boots when you start" : f.status === "forking" ? "booting…" : f.status === "deleted" ? "deleted" : `booted in ${fmtMs(f.ms ?? 0)} · ${disk.changedCount} changed`}
        </text>
        {sbLive && disk.changedCount > 0 && <circle cx="169" cy="136" r="5" fill="var(--color-run)" />}

        {/* other visitors */}
        {Array.from({ length: ghosts }).map((_, i) => (
          <rect key={i} x={236 + i * 34} y="140" width="28" height="28" rx="6" fill="var(--color-card)" stroke="var(--color-line-strong)" />
        ))}
        <text x="285" y="186" textAnchor="middle" className="fill-faint text-[10px]">
          {disk.liveForks === 0 ? "no other sandboxes" : `${disk.liveForks} other sandbox${disk.liveForks === 1 ? "" : "es"}${disk.liveForks > 3 ? ` (+${disk.liveForks - 3})` : ""}`}
        </text>
        <text x="170" y="204" textAnchor="middle" className="fill-faint text-[10px]">
          one long-running VM per visitor, deleted when you leave
        </text>
      </svg>

      <div className="mt-1 flex flex-wrap gap-2">
        <button
          onClick={onLog}
          disabled={!canInspect || !repoReady}
          className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-line px-2.5 text-xs text-slate-300 transition-colors duration-150 hover:border-disk/50 hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
          title={canInspect ? "Read the warm-up's install log from the mounted repo disk" : "Start a session to read the install log"}
        >
          <ScrollText className="size-3.5 text-disk" aria-hidden />
          Install log
          {g.installMs ? <span className="font-mono text-faint">{fmtMs(g.installMs)}</span> : null}
        </button>
        {disk.repoDiskName && (
          <span className="inline-flex min-h-8 items-center gap-1.5 rounded-md bg-muted/60 px-2.5 font-mono text-[11px] text-faint" title="This repo's Archil disk (visible in the Archil console)">
            <HardDrive className="size-3" aria-hidden />
            {disk.repoDiskName}
          </span>
        )}
        {f.name && (
          <span className="inline-flex min-h-8 items-center gap-1.5 rounded-md bg-muted/60 px-2.5 font-mono text-[11px] text-faint" title="Your sandbox">
            <Server className="size-3" aria-hidden />
            {f.name}
          </span>
        )}
      </div>
    </div>
  );
}

function describe(d: DiskState) {
  const parts = [`Shared repo disk: ${d.golden.status}.`];
  if (d.fork.status === "live") parts.push(`Your sandbox is running with it mounted read-only, ${d.changedCount} files changed.`);
  else parts.push(`Your sandbox: ${d.fork.status === "forking" ? "booting" : d.fork.status}.`);
  parts.push(`${d.liveForks} other visitor sandboxes.`);
  return parts.join(" ");
}

// ---------- shared vs yours ----------

function SharedBar({ disk }: { disk: DiskState }) {
  const total = disk.golden.fileCount ?? 0;
  if (!total || !live(disk)) return null;
  const mine = disk.changedCount;
  const pct = Math.min(100, (mine / total) * 100);
  return (
    <div className="mx-4 mb-3 rounded-lg border border-line bg-card/50 p-3">
      <div className="flex h-2 overflow-hidden rounded-full bg-disk/40" aria-hidden>
        <div className="h-full bg-run transition-[width] duration-300" style={{ width: mine ? `max(3px, ${pct}%)` : 0 }} />
      </div>
      <div className="mt-2 flex justify-between gap-3 text-[11px]">
        <span className="text-slate-300">
          <span className="mr-1 inline-block size-2 rounded-sm bg-disk/60 align-middle" aria-hidden />
          {fmtNum(Math.max(0, total - mine))} files shared (repo disk)
        </span>
        <span className="text-slate-300">
          <span className="mr-1 inline-block size-2 rounded-sm bg-run align-middle" aria-hidden />
          {fmtNum(mine)} only yours
        </span>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-faint">
        {disk.mode === "serverless"
          ? "Every VM reads the shared repo disk read-only; only what you change is stored on your own disk."
          : "Your sandbox reads the shared repo disk read-only; only what you change lives in your sandbox's own layer."}
      </p>
    </div>
  );
}

// ---------- changed files ----------

function ChangedList({ items, canInspect, onDiff }: { items: ChangedPath[]; canInspect: boolean; onDiff: (p: string) => void }) {
  const seen = useRef(new Set<string>());
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  useEffect(() => {
    const n = new Set<string>();
    for (const c of items) {
      const k = c.status + c.path;
      if (!seen.current.has(k)) {
        n.add(k);
        seen.current.add(k);
      }
    }
    if (n.size) setFresh(n);
  }, [items]);

  return (
    <ul className="space-y-1">
      {items.map((c) => {
        const s = statusOf(c.status);
        const k = c.status + c.path;
        return (
          <li key={k}>
            <button
              onClick={() => onDiff(c.path)}
              disabled={!canInspect}
              className={`group flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left transition-colors duration-150 hover:bg-muted disabled:cursor-default ${fresh.has(k) ? "animate-flash" : ""}`}
              aria-label={`${s.label}: ${c.path}. Show diff`}
            >
              <s.Icon className={`size-3.5 shrink-0 ${s.cls.split(" ")[0]}`} aria-hidden />
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-slate-200">{c.path}</span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${s.cls}`}>{s.label}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

// ---------- file map ----------

function FileMap({ tree, changedTop, active, onPick }: { tree: TreeEntry[]; changedTop: Set<string>; active: string | null; onPick: (n: string) => void }) {
  const max = Math.max(...tree.map((e) => e.bytes), 1);
  return (
    <div className="flex flex-wrap gap-1.5">
      {tree.slice(0, 40).map((e) => {
        const hot = changedTop.has(e.name);
        const weight = 1 + Math.log10(1 + (e.bytes / max) * 1000);
        return (
          <button
            key={e.name}
            onClick={() => onPick(e.name)}
            style={{ flexGrow: weight, flexBasis: `${Math.round(48 + weight * 18)}px` }}
            className={`flex min-h-11 min-w-0 cursor-pointer flex-col justify-center rounded-md border px-2 py-1.5 text-left transition-colors duration-200 ${
              hot ? "border-run/60 bg-run-soft" : "border-line bg-card/50 hover:border-line-strong"
            } ${active === e.name ? "ring-1 ring-run" : ""}`}
            title={`${e.name}: ${fmtBytes(e.bytes)}, ${fmtNum(e.files)} file${e.files === 1 ? "" : "s"}${hot ? " (you changed files here)" : ""}`}
            aria-label={`${e.name}, ${fmtBytes(e.bytes)}${hot ? ", has changes" : ""}`}
          >
            <span className="flex min-w-0 items-center gap-1">
              {e.type === "dir" ? <Folder className={`size-3 shrink-0 ${hot ? "text-run" : "text-disk/70"}`} aria-hidden /> : <FileIcon className={`size-3 shrink-0 ${hot ? "text-run" : "text-faint"}`} aria-hidden />}
              <span className="truncate font-mono text-[11px] text-slate-200">{e.name}</span>
            </span>
            <span className="font-mono text-[10px] text-faint">{fmtBytes(e.bytes)}</span>
          </button>
        );
      })}
    </div>
  );
}

// ---------- timeline ----------

const KIND_ICON: Record<TimelineKind, typeof Activity> = {
  warmup: Loader2,
  branch: GitBranch,
  boot: HardDrive,
  prompt: TerminalIcon,
  command: TerminalIcon,
  write: FileDiff,
  step: CheckCircle2,
  delete: Trash2,
  error: CircleAlert,
  vm: Cpu,
  disk: HardDrive,
};
const KIND_COLOR: Record<TimelineKind, string> = {
  warmup: "text-disk",
  branch: "text-run",
  boot: "text-disk",
  prompt: "text-run",
  command: "text-dim",
  write: "text-run",
  step: "text-run",
  delete: "text-faint",
  error: "text-bad",
  vm: "text-run",
  disk: "text-disk",
};

function Timeline({ items }: { items: TimelineItem[] }) {
  return (
    <ol className="relative space-y-0.5 border-l border-line pl-4" aria-live="polite" aria-relevant="additions">
      {[...items].reverse().slice(0, 60).map((it) => {
        const Icon = it.kind === "warmup" ? Diamond : KIND_ICON[it.kind];
        return (
          <li key={it.id} className="relative flex items-center gap-2 py-1 text-xs">
            <span className="absolute -left-[22px] flex size-3 items-center justify-center rounded-full bg-bg">
              <Icon className={`size-3 ${it.bad ? "text-bad" : KIND_COLOR[it.kind]}`} aria-hidden />
            </span>
            <span className="w-12 shrink-0 font-mono text-[10px] tabular-nums text-faint">+{(it.at / 1000).toFixed(1)}s</span>
            <span className={`min-w-0 flex-1 truncate ${it.bad ? "text-bad" : "text-slate-300"}`}>{it.label}</span>
            {it.ms != null && <span className="shrink-0 font-mono text-[10px] text-dim">{fmtMs(it.ms)}</span>}
          </li>
        );
      })}
    </ol>
  );
}

// ---------- drawer ----------

function DrawerView({ drawer, onClose }: { drawer: Drawer; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus();
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const loading = drawer.text === undefined && !drawer.error;
  const title = drawer.kind === "diff" ? drawer.path : "Warm-up install log";

  return (
    <div className="absolute inset-0 z-10 flex flex-col bg-bg/98 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={title}>
      <div className="flex items-center gap-2 border-b border-line px-4 py-3">
        {drawer.kind === "diff" ? <FileDiff className="size-4 text-run" aria-hidden /> : <ScrollText className="size-4 text-disk" aria-hidden />}
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-fg">{title}</span>
        <button ref={closeRef} onClick={onClose} className="flex size-8 cursor-pointer items-center justify-center rounded text-dim transition-colors hover:bg-muted hover:text-fg" aria-label="Close">
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {drawer.kind === "log" && (
        <p className="border-b border-line px-4 py-2 text-[11px] leading-relaxed text-faint">
          Written once by the warm-up onto this repo&apos;s Archil disk. It&apos;s read from the shared disk: it was never copied to you.
        </p>
      )}
      <div className="thin-scroll flex-1 overflow-auto p-4">
        {loading && (
          <p className="inline-flex items-center gap-2 text-xs text-dim">
            <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden /> Reading from the disk…
          </p>
        )}
        {drawer.error && <p className="text-xs text-bad">{drawer.error}</p>}
        {drawer.text !== undefined && (
          <pre className="font-mono text-[11px] leading-relaxed">
            {drawer.text
              ? drawer.text.split("\n").map((l, i) => (
                  <div
                    key={i}
                    className={
                      drawer.kind !== "diff" || (drawer.status === "??" && !l.startsWith("diff"))
                        ? drawer.kind === "diff"
                          ? "text-run"
                          : "text-slate-300"
                        : l.startsWith("+") && !l.startsWith("+++")
                          ? "bg-run/10 text-run"
                          : l.startsWith("-") && !l.startsWith("---")
                            ? "bg-bad/10 text-bad"
                            : l.startsWith("@@")
                              ? "text-disk"
                              : "text-dim"
                    }
                  >
                    {l || " "}
                  </div>
                ))
              : "(empty)"}
          </pre>
        )}
        {drawer.kind === "diff" && drawer.truncated && <p className="mt-2 text-xs text-faint">Truncated at 40 KB.</p>}
      </div>
    </div>
  );
}

function Section({ title, icon: Icon, right, children }: { title: string; icon: typeof Activity; right?: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-line px-4 py-4">
      <h3 className="mb-2.5 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wider text-dim">
        <Icon className="size-3.5" aria-hidden />
        {title}
        {right && <span className="ml-auto font-mono text-[11px] normal-case tracking-normal text-faint">{right}</span>}
      </h3>
      {children}
    </section>
  );
}

