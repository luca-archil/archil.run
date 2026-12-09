"use client";

import { BookOpen, Cpu, HardDrive, Loader2, Play, Power, RotateCcw, Server, SquareTerminal, Timer as TimerIcon, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Mode, RepoView, Tour } from "@/lib/orchestrator";
import { fmtBytes, fmtMs, fmtNum } from "@/lib/format";
import { Terminal, type ControlMessage, type SessionEvent, type TerminalHandle } from "./Terminal";
import { Turnstile, turnstileEnabled } from "./Turnstile";
import { currentStep, MissionPanel, type StepDone } from "./workspace/MissionPanel";
import { DiskPanel, type ChangedPath, type DiskState, type Drawer, type TimelineItem, type TimelineKind, type TreeEntry, type VmRun } from "./workspace/DiskPanel";

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "queued"; position: number; etaSec: number }
  | { kind: "live"; wsUrl: string; sessionId: string }
  | { kind: "ended"; summary: Summary }
  | { kind: "error"; message: string; signIn?: boolean };

interface Summary {
  reason: string;
  commands: number;
  changedFiles: number;
  durationMs: number;
  installMsSaved: number;
  vms?: number;
  vmMs?: number;
  usd?: number;
}

interface WarmStep {
  step: string;
  status: "running" | "done" | "failed" | "skipped";
  ms?: number;
  detail?: string;
}

const STEP_LABEL: Record<Mode, Record<string, string>> = {
  // Both modes set up the same Archil disk.
  machine: {
    check: "Check repo on GitHub",
    disk: "Create this repo's Archil disk",
    clone: "Clone onto the disk (one VM)",
    detect: "Detect stack",
    install: "Install dependencies onto the disk (one VM)",
    ready: "Disk ready for every visitor",
  },
  serverless: {
    check: "Check repo on GitHub",
    disk: "Create this repo's Archil disk",
    clone: "Clone onto the disk (one VM)",
    detect: "Detect stack",
    install: "Install dependencies onto the disk (one VM)",
    ready: "Disk ready for every visitor",
  },
};

const REASON_TEXT: Record<string, string> = {
  user: "You ended the session.",
  idle: "Session ended after 10 minutes without input.",
  hard_cap: "Session reached the 30-minute limit.",
  disconnect: "You left, so we cleaned up.",
  shell_exit: "The shell exited.",
  cpu_abuse: "Session ended: sustained 100% CPU.",
  error: "Something went wrong.",
  shutdown: "The server restarted.",
};

type Tab = "guide" | "terminal" | "disk";

export function Workspace({ owner, repo, initial }: { owner: string; repo: string; initial: RepoView }) {
  const [view, setView] = useState(initial);
  const [mode, setMode] = useState<Mode>("serverless");
  const sv = mode === "serverless";
  const [liveTour, setLiveTour] = useState<Tour | undefined>();
  const tour = liveTour ?? (sv ? view.tourServerless : view.tour);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [tab, setTab] = useState<Tab>("terminal");

  // Session-derived state (all from real orchestrator events).
  const [warmSteps, setWarmSteps] = useState<WarmStep[]>([]);
  const [completed, setCompleted] = useState<Map<string, StepDone>>(new Map());
  const [promptMs, setPromptMs] = useState<number | null>(null);
  const [fork, setFork] = useState<DiskState["fork"]>({ status: "none" });
  const [changed, setChanged] = useState<ChangedPath[]>([]);
  const [changedCount, setChangedCount] = useState(0);
  const [liveForks, setLiveForks] = useState(0);
  const [tree, setTree] = useState<TreeEntry[] | undefined>();
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [warmStepLabel, setWarmStepLabel] = useState<string | undefined>();
  const [goldenOverride, setGoldenOverride] = useState<DiskState["golden"]["status"] | null>(null);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [scratch, setScratch] = useState<DiskState["scratch"]>({ status: "none" });
  const [repoDiskName, setRepoDiskName] = useState<string | undefined>();
  const [vms, setVms] = useState<VmRun[]>([]);
  const [vmTotals, setVmTotals] = useState({ count: 0, ms: 0, usd: 0 });

  const [clickAt, setClickAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const termRef = useRef<TerminalHandle>(null);
  const ticket = useRef<string | undefined>(undefined);
  const [captcha, setCaptcha] = useState<string | null>(null);
  const clickRef = useRef<number | null>(null);
  const seq = useRef(0);
  const lastChanged = useRef(0);

  const live = phase.kind === "live";
  const canRun = live && promptMs !== null;

  const log = useCallback((kind: TimelineKind, label: string, ms?: number, bad?: boolean) => {
    const at = clickRef.current === null ? 0 : performance.now() - clickRef.current;
    setTimeline((t) => [...t.slice(-199), { id: ++seq.current, at, kind, label, ms, bad }]);
  }, []);

  // Timer ticks until the prompt appears.
  useEffect(() => {
    if (clickAt === null || promptMs !== null) return;
    let raf = 0;
    const tick = () => {
      setNow(performance.now());
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [clickAt, promptMs]);

  const refreshView = useCallback(async () => {
    const r = await fetch(`/api/repo/${owner}/${repo}`);
    if (!r.ok) return;
    setView(await r.json());
  }, [owner, repo]);

  // The tour is generated in the background on first view; poll briefly until it lands.
  useEffect(() => {
    if (tour || !(view.manifest ?? view.serverless?.manifest)) return;
    let n = 0;
    const id = setInterval(() => {
      if (++n > 10) clearInterval(id);
      void refreshView();
    }, 2500);
    return () => clearInterval(id);
  }, [tour, view.manifest, view.serverless?.manifest, refreshView]);

  const start = useCallback(async () => {
    if (clickRef.current === null) {
      clickRef.current = performance.now();
      setClickAt(clickRef.current);
    }
    setPhase((p) => (p.kind === "queued" ? p : { kind: "starting" }));
    const res = await fetch("/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: `${owner}/${repo}`, cols: 120, rows: 32, mode, ticket: ticket.current, turnstile: captcha ?? undefined }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 429 && body.queue) {
      ticket.current = body.queue.ticket;
      setPhase({ kind: "queued", position: body.queue.position, etaSec: body.queue.etaSec });
      setTimeout(() => void start(), 5000);
      return;
    }
    ticket.current = undefined;
    if (!res.ok) {
      setPhase({ kind: "error", message: body.error ?? "Could not start a session.", signIn: !!body.signIn });
      clickRef.current = null;
      setClickAt(null);
      return;
    }
    setPhase({ kind: "live", wsUrl: body.wsUrl, sessionId: body.sessionId });
  }, [owner, repo, captcha, mode]);

  const onEvent = useCallback(
    (e: SessionEvent) => {
      switch (e.type) {
        case "session_started":
          if (e.mode === "serverless") setScratch({ status: "creating" });
          else setFork({ status: "forking" });
          break;
        case "disk_attached":
          setRepoDiskName(e.disk as string | undefined);
          log("disk", "Repo disk ready to mount (read-only, shared)");
          break;
        case "disk_created":
          setScratch({ status: "live", name: String(e.disk), ms: e.ms });
          log("disk", "Created your own disk (read-write)", e.ms);
          break;
        case "disk_deleted":
          setScratch((d) => ({ ...d, status: "deleted" }));
          log("delete", "Your disk deleted", e.ms);
          break;
        case "vm_started":
          setVms((v) => [...v.slice(-199), { n: Number(e.n), kind: String(e.kind), status: "running" }]);
          break;
        case "vm_finished": {
          const n = Number(e.n);
          const exit = typeof e.exit_code === "number" ? e.exit_code : undefined;
          setVms((v) => v.map((x) => (x.n === n ? { ...x, status: "done", exit, startMs: e.start_ms as number | undefined, totalMs: e.total_ms as number | undefined } : x)));
          setVmTotals({ count: Number(e.vms) || 0, ms: Number(e.vm_ms) || 0, usd: Number(e.est_usd) || 0 });
          const what = e.kind === "command" ? "ran your command" : e.kind === "diff" ? "read a diff" : "read the install log";
          log("vm", `VM #${n} ${what}${exit != null ? `, exit ${exit}` : ""}, deleted`, e.total_ms as number | undefined, exit != null && exit !== 0);
          break;
        }
        case "vm_failed":
          setVms((v) => v.map((x) => (x.n === Number(e.n) ? { ...x, status: "failed" } : x)));
          log("error", `VM #${e.n} failed to start`, undefined, true);
          break;
        case "warmup_step": {
          const s = e as unknown as WarmStep;
          const labels = STEP_LABEL[e.mode === "serverless" ? "serverless" : "machine"];
          setGoldenOverride((s.step === "checkpoint" || s.step === "ready") && s.status === "done" ? "ready" : s.status === "failed" ? "failed" : "warming");
          setWarmStepLabel(s.status === "running" ? `${labels[s.step] ?? s.step}…` : undefined);
          if (s.status !== "running") log("warmup", `${labels[s.step] ?? s.step}${s.status === "failed" ? " failed" : ""}`, s.ms, s.status === "failed");
          setWarmSteps((prev) => {
            const i = prev.findIndex((x) => x.step === s.step);
            if (i === -1) return [...prev, s];
            const next = [...prev];
            next[i] = s;
            return next;
          });
          break;
        }
        case "branch_created":
          setFork({ status: "live", name: String(e.sandbox), ms: e.ms });
          log("branch", "Forked the golden checkpoint (branch + boot)", e.ms);
          void refreshView();
          break;
        case "sandbox_booted":
          setFork({ status: "live", name: String(e.sandbox), ms: e.ms });
          log("boot", "Your sandbox booted with the repo disk mounted read-only", e.ms);
          void refreshView();
          break;
        case "sandbox_started":
          log("boot", "Overlay mounted, shell attached in your sandbox", e.ms);
          break;
        case "prompt_ready":
          setPromptMs(Math.round(performance.now() - (clickRef.current ?? performance.now())));
          log("prompt", "Prompt ready (server-side)", e.ms);
          break;
        case "tour_ready":
          setLiveTour(e.tour as Tour);
          break;
        case "step_completed":
          setCompleted((m) => new Map(m).set(String(e.step), { skipped: !!e.skipped }));
          log("step", `${e.skipped ? "Skipped" : "Completed"}: ${e.title}`);
          break;
        case "command_finished": {
          if (sv) break; // the VM entry already says how it ended
          const code = Number(e.exit_code);
          log("command", `Command exited ${code}`, typeof e.duration_ms === "number" ? e.duration_ms : undefined, code !== 0);
          break;
        }
        case "disk_stats": {
          const n = Number(e.changed_files) || 0;
          setChangedCount(n);
          if (Array.isArray(e.changed)) setChanged(e.changed as ChangedPath[]);
          if (typeof e.live_forks === "number") setLiveForks(e.live_forks);
          if (n !== lastChanged.current) {
            log("write", `${n} file${n === 1 ? "" : "s"} now differ from the repo disk`);
            lastChanged.current = n;
          }
          break;
        }
        case "disk_tree":
          setTree(e.entries as TreeEntry[]);
          break;
        case "sandbox_stopped":
          setFork((f) => ({ ...f, status: "deleted" }));
          log("delete", "Your sandbox deleted", e.ms);
          break;
        case "error":
          log("error", String(e.message), undefined, true);
          setPhase({ kind: "error", message: String(e.message) });
          break;
        case "session_ended":
          setFork((f) => ({ ...f, status: "deleted" }));
          setDrawer(null);
          setPhase({
            kind: "ended",
            summary: {
              reason: String(e.reason),
              commands: Number(e.commands) || 0,
              changedFiles: Number(e.changed_files) || 0,
              durationMs: Number(e.duration_ms) || 0,
              installMsSaved: Number(e.install_ms_saved) || 0,
              vms: typeof e.vms === "number" ? e.vms : undefined,
              vmMs: typeof e.vm_ms === "number" ? e.vm_ms : undefined,
              usd: typeof e.est_usd === "number" ? e.est_usd : undefined,
            },
          });
          break;
      }
    },
    [log, refreshView, sv],
  );

  const onMessage = useCallback((m: ControlMessage) => {
    if (m.t === "diff") {
      setDrawer((d) =>
        d?.kind === "diff" && d.path === m.path
          ? { kind: "diff", path: d.path, status: m.status as string, text: m.text as string | undefined, error: m.error as string | undefined, truncated: !!m.truncated }
          : d,
      );
    } else if (m.t === "peek") {
      setDrawer((d) => (d?.kind === "log" ? { kind: "log", text: m.text as string | undefined, error: m.error as string | undefined } : d));
    }
  }, []);

  const reset = () => {
    clickRef.current = null;
    lastChanged.current = 0;
    setClickAt(null);
    setPromptMs(null);
    setWarmSteps([]);
    setCompleted(new Map());
    setFork({ status: "none" });
    setChanged([]);
    setChangedCount(0);
    setLiveForks(0);
    setTree(undefined);
    setTimeline([]);
    setGoldenOverride(null);
    setDrawer(null);
    setScratch({ status: "none" });
    setVms([]);
    setVmTotals({ count: 0, ms: 0, usd: 0 });
    setLiveTour(undefined);
    setPhase({ kind: "idle" });
    void refreshView();
  };

  // Both modes run on the repo's Archil disk.
  const m = view.serverless?.manifest;
  const repoStatus = view.serverless?.status ?? "cold";
  const elapsed = promptMs !== null ? promptMs : clickAt !== null ? now - clickAt : null;
  const step = currentStep(tour, completed);
  const coldOverlay = live && warmSteps.length > 0 && promptMs === null;

  const disk: DiskState = useMemo(
    () => ({
      mode,
      scratch,
      repoDiskName: repoDiskName ?? view.serverless?.diskName,
      vms,
      vmTotals,
      golden: {
        status: goldenOverride ?? repoStatus,
        checkpoint: undefined,
        sha: m?.sha,
        sizeBytes: m?.sizeBytes,
        fileCount: m?.fileCount,
        packageCount: m?.packageCount,
        installMs: m?.installMs,
        warmStep: warmStepLabel,
      },
      fork,
      liveForks,
      changed,
      changedCount,
      tree,
      timeline,
    }),
    [mode, scratch, repoDiskName, view.serverless?.diskName, vms, vmTotals, goldenOverride, repoStatus, sv, view.checkpoint, m, warmStepLabel, fork, liveForks, changed, changedCount, tree, timeline],
  );

  const revealValues = {
    forkTime: fork.ms != null ? fmtMs(fork.ms) : "about a second",
    packages: m ? fmtNum(m.packageCount) : "…",
    installTime: m ? fmtMs(m.installMs) : "…",
  };

  const run = (cmd: string) => {
    termRef.current?.paste(cmd + "\r");
    setTab("terminal");
  };

  const col = (t: Tab) => (tab === t ? "flex" : "hidden lg:flex");

  return (
    <div className="flex h-[calc(100vh-3.5rem)] flex-col">
      {/* Top bar */}
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-line px-4 text-sm">
        <span className="truncate font-mono text-dim">
          {owner}/<span className="text-fg">{repo}</span>
        </span>
        {view.behind && <span className="hidden rounded bg-warn/15 px-2 py-0.5 text-xs text-warn sm:inline">new commits · refreshing</span>}
        {phase.kind !== "idle" && (
          <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${sv ? "bg-run-soft text-run" : "bg-disk-soft text-disk"}`}>
            {sv ? <Cpu className="size-3" aria-hidden /> : <Server className="size-3" aria-hidden />}
            {sv ? "serverless" : "full machine"}
          </span>
        )}
        {m && (
          <span className="hidden items-center gap-1 text-xs text-faint md:inline-flex">
            <Zap className="size-3 text-run" aria-hidden />
            {fmtNum(m.packageCount)} packages pre-installed · {fmtBytes(m.sizeBytes)}
          </span>
        )}
        <div className="ml-auto flex items-center gap-3">
          {elapsed !== null && <Timer ms={elapsed} done={promptMs !== null} />}
          {live && (
            <button
              onClick={() => termRef.current?.end()}
              className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-line px-3 text-xs text-slate-300 transition-colors duration-150 hover:border-bad/60 hover:text-fg"
            >
              <Power className="size-3.5" aria-hidden />
              End session
            </button>
          )}
        </div>
      </div>

      {/* Small screens: tabs between the three panels (terminal stays mounted). */}
      <div className="flex shrink-0 border-b border-line lg:hidden" role="tablist" aria-label="Panels">
        {(
          [
            ["guide", "Guide", BookOpen],
            ["terminal", "Terminal", SquareTerminal],
            ["disk", "Disk", HardDrive],
          ] as const
        ).map(([t, label, Icon]) => (
          <button
            key={t}
            role="tab"
            aria-selected={tab === t}
            onClick={() => setTab(t)}
            className={`flex min-h-11 flex-1 cursor-pointer items-center justify-center gap-1.5 text-xs transition-colors ${tab === t ? "border-b-2 border-run text-fg" : "text-dim"}`}
          >
            <Icon className="size-3.5" aria-hidden />
            {label}
          </button>
        ))}
      </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[320px_minmax(0,1fr)_380px]">
        {/* Left: guided test drive */}
        <aside className={`${col("guide")} min-h-0 flex-col border-line bg-bg lg:border-r`} aria-label="Test drive steps">
          <MissionPanel
            tour={tour}
            description={view.description}
            completed={completed}
            canRun={canRun}
            preview={!live}
            revealValues={revealValues}
            onRun={run}
            onSkip={(id) => termRef.current?.send({ t: "skip", step: id })}
          />
        </aside>

        {/* Center: terminal (a component in the layout: SPEC §3 rule 3) */}
        <section className={`${col("terminal")} min-h-0 flex-col bg-ink`} aria-label="Terminal">
          {live && promptMs !== null && step?.command && (
            <div className="flex shrink-0 items-center gap-3 border-b border-line bg-card/60 px-3 py-2">
              <span className="shrink-0 text-[11px] font-medium uppercase tracking-wider text-run">Next</span>
              <span className="hidden shrink-0 truncate text-xs text-slate-300 xl:inline">{step.title}</span>
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-dim">$ {step.command}</code>
              <button
                onClick={() => run(step.command!)}
                className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded bg-run px-3 text-xs font-semibold text-ink transition-colors duration-150 hover:bg-green-400"
              >
                <Play className="size-3 fill-current" aria-hidden />
                Run
              </button>
            </div>
          )}
          <div className="relative min-h-[50vh] flex-1">
            {live && (
              <div className="absolute inset-0">
                <Terminal ref={termRef} wsUrl={phase.wsUrl} onEvent={onEvent} onMessage={onMessage} />
              </div>
            )}
            {coldOverlay && (
              <div className="absolute inset-0 overflow-auto bg-ink/95 p-8">
                <WarmupList steps={warmSteps} labels={STEP_LABEL[mode]} />
              </div>
            )}
            {live && !coldOverlay && promptMs === null && (
              <Centered>
                <Loader2 className="size-5 text-run motion-safe:animate-spin" aria-hidden />
                <p className="mt-3 text-sm text-slate-300">{sv ? "Creating your own Archil disk…" : "Booting your sandbox with the repo disk mounted…"}</p>
                <p className="mt-1 text-xs text-faint">{sv ? "No machine to boot: each command will get its own VM." : "One VM for your whole session. Watch the disk panel."}</p>
              </Centered>
            )}
            {phase.kind === "idle" && (
              <StartCard
                view={view}
                mode={mode}
                onMode={(md) => {
                  setMode(md);
                  setLiveTour(undefined);
                }}
                onStart={start}
                canStart={!turnstileEnabled || !!captcha}
                turnstile={<Turnstile onToken={setCaptcha} />}
              />
            )}
            {phase.kind === "starting" && (
              <Centered>
                <Loader2 className="size-5 text-run motion-safe:animate-spin" aria-hidden />
                <p className="mt-3 text-sm text-dim">Starting…</p>
              </Centered>
            )}
            {phase.kind === "queued" && (
              <Centered>
                <p className="text-lg text-fg">You&apos;re #{phase.position} in line</p>
                <p className="mt-1 text-sm text-dim">All sandboxes are busy. Estimated wait: ~{Math.max(1, Math.round(phase.etaSec / 60))} min.</p>
              </Centered>
            )}
            {phase.kind === "error" && (
              <Centered>
                <p className="text-bad">{phase.message}</p>
                {phase.signIn && (
                  <a
                    href={`/api/auth/signin?callbackUrl=${encodeURIComponent(`/gh/${owner}/${repo}`)}`}
                    className="mt-4 rounded-md bg-fg px-4 py-2 text-sm font-medium text-ink transition-colors hover:bg-slate-200"
                  >
                    Sign in with GitHub
                  </a>
                )}
                <button onClick={reset} className="mt-4 inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-muted px-4 py-2 text-sm text-fg transition-colors hover:bg-line">
                  <RotateCcw className="size-3.5" aria-hidden />
                  Try again
                </button>
              </Centered>
            )}
            {phase.kind === "ended" && <SummaryCard s={phase.summary} steps={tour ? `${[...completed.values()].filter((d) => !d.skipped).length}/${tour.steps.length}` : null} onAgain={reset} />}
          </div>
        </section>

        {/* Right: what the Archil disk is doing */}
        <aside className={`${col("disk")} min-h-0 flex-col border-line bg-bg lg:border-l`} aria-label="Archil disk">
          <DiskPanel
            disk={disk}
            canInspect={canRun}
            drawer={drawer}
            onDiff={(path) => {
              setDrawer({ kind: "diff", path });
              termRef.current?.send({ t: "diff", path, req: Date.now() });
            }}
            onLog={() => {
              setDrawer({ kind: "log" });
              termRef.current?.send({ t: "peek", what: "install_log" });
            }}
            onCloseDrawer={() => setDrawer(null)}
          />
        </aside>
      </div>
    </div>
  );
}

function Timer({ ms, done }: { ms: number; done: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 font-mono text-sm tabular-nums ${done ? "text-run" : "text-slate-300"}`} aria-live={done ? "polite" : "off"}>
      <TimerIcon className="size-3.5" aria-hidden />
      {(ms / 1000).toFixed(2)}s{done && <span className="hidden sm:inline"> to prompt</span>}
    </span>
  );
}

const TRADEOFFS: Record<Mode, { pro: string[]; con: string[] }> = {
  serverless: {
    pro: ["Terminal in ~0.1 s", "Costs nothing while you read", "Repo on a real Archil disk"],
    con: ["~0.4 s per command", "No servers, ports or background jobs", "5-minute limit per command"],
  },
  machine: {
    pro: ["Instant commands, tab completion", "Dev servers, ports, background jobs", "Long-running commands"],
    con: ["~1–3 s to boot your sandbox", "Billed per hour while it runs", "One sandbox per visitor, so a queue"],
  },
};

const MODES: { id: Mode; label: string; Icon: typeof Cpu; blurb: string }[] = [
  { id: "serverless", label: "Serverless", Icon: Cpu, blurb: "Every command boots a fresh VM with this repo's Archil disk attached. Nothing runs between commands." },
  { id: "machine", label: "Full machine", Icon: Server, blurb: "Your own long-running sandbox with the same Archil disk mounted. For dev servers and anything over 5 minutes." },
];

function StartCard({
  view,
  mode,
  onMode,
  onStart,
  canStart,
  turnstile,
}: {
  view: RepoView;
  mode: Mode;
  onMode: (m: Mode) => void;
  onStart: () => void;
  canStart: boolean;
  turnstile: React.ReactNode;
}) {
  const sv = mode === "serverless";
  // One Archil disk serves both modes.
  const status = view.serverless?.status ?? "cold";
  const m = view.serverless?.manifest;
  const error = view.serverless?.error;
  const ready = status === "ready";
  return (
    <Centered>
      <div className="w-full max-w-md">
        <div role="radiogroup" aria-label="How to run this repo" className="grid grid-cols-2 gap-2">
          {MODES.map((o) => {
            const on = o.id === mode;
            return (
              <button
                key={o.id}
                role="radio"
                aria-checked={on}
                onClick={() => onMode(o.id)}
                className={`cursor-pointer rounded-lg border p-3 text-left transition-colors duration-150 ${on ? "border-run/60 bg-run-soft" : "border-line bg-card/50 hover:border-line-strong"}`}
              >
                <span className={`flex items-center gap-1.5 text-sm font-medium ${on ? "text-fg" : "text-slate-300"}`}>
                  <o.Icon className={`size-4 ${on ? "text-run" : "text-dim"}`} aria-hidden />
                  {o.label}
                  {o.id === "serverless" && <span className="ml-auto rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-dim">default</span>}
                </span>
                <span className="mt-1 block text-[12px] leading-snug text-dim">{o.blurb}</span>
              </button>
            );
          })}
        </div>

        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-line bg-card/30 px-3 py-2.5 text-[12px] leading-snug">
          <ul className="space-y-1" aria-label="Advantages">
            {TRADEOFFS[mode].pro.map((t) => (
              <li key={t} className="text-slate-300">
                <span className="mr-1 text-run" aria-hidden>+</span>
                {t}
              </li>
            ))}
          </ul>
          <ul className="space-y-1" aria-label="Disadvantages">
            {TRADEOFFS[mode].con.map((t) => (
              <li key={t} className="text-dim">
                <span className="mr-1 text-warn" aria-hidden>−</span>
                {t}
              </li>
            ))}
          </ul>
          <a href="/compare" target="_blank" className="col-span-2 mt-1 text-[11px] text-run hover:underline">
            Compare both modes in detail →
          </a>
        </div>

        {status === "failed" && error && <p className="mt-4 text-sm text-bad">{error}</p>}
        <button
          onClick={onStart}
          disabled={!canStart}
          className="mt-5 inline-flex cursor-pointer items-center gap-2 rounded-lg bg-run px-6 py-3 font-semibold text-ink shadow-lg shadow-run/20 transition-colors duration-150 hover:bg-green-400 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <SquareTerminal className="size-4.5" aria-hidden />
          {ready ? "Open terminal" : status === "failed" ? "Retry warm-up" : "Warm up & open terminal"}
        </button>
        <p className="mt-3 text-sm leading-relaxed text-dim">
          {ready && m
            ? sv
              ? `On its own Archil disk with ${fmtNum(m.packageCount)} packages installed. You get a terminal in about 0.1 s.`
              : `On its own Archil disk with ${fmtNum(m.packageCount)} packages installed. Your sandbox boots with it mounted in a second or two.`
            : status === "warming"
              ? "Someone is warming this repo up right now. You'll join in."
              : sv
                ? "First visit: we put the repo and its dependencies on an Archil disk once (about 15 s)."
                : "First visit: we put the repo and its dependencies on an Archil disk once (about 15 s). Then your sandbox mounts it."}
        </p>
        <p className="mt-5 text-xs leading-relaxed text-faint">
          You&apos;ll run someone else&apos;s code in a throwaway environment. Don&apos;t paste secrets. Your changes are private to you and deleted when you leave.
        </p>
        {turnstile}
      </div>
    </Centered>
  );
}

function WarmupList({ steps, labels }: { steps: WarmStep[]; labels: Record<string, string> }) {
  return (
    <div className="mx-auto max-w-xl">
      <h2 className="text-lg font-medium text-fg">Warming up this repo</h2>
      <p className="mt-1 text-sm text-dim">You wait this long once, so nobody else has to. Watch the repo disk fill in on the right.</p>
      <ol className="mt-6 space-y-3">
        {Object.keys(labels).map((name) => {
          const s = steps.find((x) => x.step === name);
          const color = !s ? "border-line" : s.status === "failed" ? "border-bad bg-bad" : s.status === "running" ? "border-warn motion-safe:animate-pulse" : "border-run bg-run";
          return (
            <li key={name} className="flex gap-3 text-sm">
              <span className={`mt-1 size-3 shrink-0 rounded-full border-2 ${color}`} aria-hidden />
              <div className="min-w-0 flex-1">
                <div className="flex justify-between gap-4">
                  <span className={s ? "text-slate-200" : "text-faint"}>
                    {labels[name]}
                    <span className="sr-only">: {s?.status ?? "pending"}</span>
                  </span>
                  {s?.ms != null && <span className="font-mono text-xs text-dim">{fmtMs(s.ms)}</span>}
                </div>
                {s?.detail && <p className={`mt-0.5 truncate font-mono text-xs ${s.status === "failed" ? "whitespace-pre-wrap text-bad" : "text-faint"}`}>{s.detail}</p>}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function SummaryCard({ s, steps, onAgain }: { s: Summary; steps: string | null; onAgain: () => void }) {
  return (
    <Centered>
      <div className="w-full max-w-md rounded-xl border border-line bg-card p-6 text-left">
        <p className="text-xs font-medium uppercase tracking-wider text-faint">Session over</p>
        <p className="mt-2 text-lg text-fg">
          You changed {s.changedFiles} file{s.changedFiles === 1 ? "" : "s"}, ran {s.commands} command{s.commands === 1 ? "" : "s"}
          {s.installMsSaved > 0 && <>, and skipped ~{fmtMs(s.installMsSaved)} of installing</>}.
        </p>
        {steps && <p className="mt-1 text-sm text-slate-300">Test drive: {steps} steps done.</p>}
        {s.vms != null && (
          <p className="mt-1 text-sm text-slate-300">
            {s.vms} VM{s.vms === 1 ? "" : "s"} booted, {fmtMs(s.vmMs ?? 0)} of compute, ≈ ${(s.usd ?? 0).toFixed(4)}. Nothing was running between your commands.
          </p>
        )}
        <p className="mt-2 text-sm text-dim">
          {REASON_TEXT[s.reason] ?? s.reason}{" "}
          {s.vms != null ? "Your disk is deleted; the repo disk stays ready for the next person." : "Your sandbox is deleted; the repo disk stays ready for the next person."}
        </p>
        <button
          onClick={onAgain}
          className="mt-5 inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-run px-4 py-2 text-sm font-semibold text-ink transition-colors hover:bg-green-400"
        >
          <RotateCcw className="size-3.5" aria-hidden />
          Start again
        </button>
      </div>
    </Centered>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">{children}</div>;
}
