"use client";

import { BookOpen, Cpu, HardDrive, Loader2, Play, Power, RotateCcw, SquareTerminal, Timer as TimerIcon, TriangleAlert, X, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RepoView } from "@/lib/types";
import { fmtBytes, fmtMs, fmtNum } from "@/lib/format";
import { Terminal, type SessionEvent, type TerminalHandle } from "./Terminal";
import { Turnstile, turnstileEnabled } from "./Turnstile";
import { currentStep, MissionPanel, type StepDone } from "./workspace/MissionPanel";
import { toArchilConfig } from "@/lib/archil-config";
import { AskClaude } from "./workspace/AskClaude";
import { PinConfig } from "./workspace/PinConfig";
import { DiskPanel, type ChangedPath, type DiskState, type Drawer, type TimelineItem, type TimelineKind, type TreeEntry, type VmRun } from "./workspace/DiskPanel";

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "busy" }
  | { kind: "live"; sessionId: string }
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

const STEP_LABEL: Record<string, string> = {
  check: "Check repo on GitHub",
  disk: "Create this repo's Archil disk",
  clone: "Clone onto the disk (one VM)",
  detect: "Detect stack",
  install: "Install and build onto the disk",
  ready: "Disk ready for every visitor",
};

const REASON_TEXT: Record<string, string> = {
  user: "You ended the session.",
  idle: "Session ended after 10 minutes without input.",
  hard_cap: "Session reached the 30-minute limit.",
  disconnect: "You left, so we cleaned up.",
  error: "Something went wrong.",
  shutdown: "The server restarted.",
};

/** Client-side mirrors of the server's limits (the server's sweep enforces them regardless). */
const IDLE_MS = 10 * 60_000;
const HARD_CAP_MS = 30 * 60_000;

type Tab = "guide" | "terminal" | "disk";

export function Workspace({ owner, repo, initial }: { owner: string; repo: string; initial: RepoView }) {
  const [view, setView] = useState(initial);
  const tour = view.tour;
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [tab, setTab] = useState<Tab>("terminal");

  // Session-derived state (all from real server events).
  const [warmSteps, setWarmSteps] = useState<WarmStep[]>([]);
  const [completed, setCompleted] = useState<Map<string, StepDone>>(new Map());
  const [promptMs, setPromptMs] = useState<number | null>(null);
  const [changed, setChanged] = useState<ChangedPath[]>([]);
  const [changedCount, setChangedCount] = useState(0);
  const [liveForks, setLiveForks] = useState(0);
  const [tree, setTree] = useState<TreeEntry[] | undefined>();
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [warmStepLabel, setWarmStepLabel] = useState<string | undefined>();
  const [repoOverride, setRepoOverride] = useState<DiskState["repo"]["status"] | null>(null);
  const [drawer, setDrawer] = useState<Drawer | null>(null);
  const [scratch, setScratch] = useState<DiskState["scratch"]>({ status: "none" });
  const [repoDiskName, setRepoDiskName] = useState<string | undefined>();
  const [vms, setVms] = useState<VmRun[]>([]);
  const [vmTotals, setVmTotals] = useState({ count: 0, ms: 0, usd: 0 });

  const [clickAt, setClickAt] = useState<number | null>(null);
  const [now, setNow] = useState(0);
  const termRef = useRef<TerminalHandle>(null);
  const [captcha, setCaptcha] = useState<string | null>(null);
  const clickRef = useRef<number | null>(null);
  const seq = useRef(0);
  const lastChanged = useRef(0);
  const sessionRef = useRef<string | null>(null);
  const lastInput = useRef(0);

  const live = phase.kind === "live";
  const sessionId = phase.kind === "live" ? phase.sessionId : null;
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

  // The tour is generated in the background on first view; poll until it lands.
  useEffect(() => {
    if (tour || !(view.serverless?.manifest || live)) return;
    let n = 0;
    const id = setInterval(() => {
      if (++n > 40) clearInterval(id);
      void refreshView();
    }, 3000);
    return () => clearInterval(id);
  }, [tour, view.serverless?.manifest, live, refreshView]);

  const onEvent = useCallback(
    (e: SessionEvent) => {
      switch (e.type) {
        case "session_started":
          setScratch({ status: "creating" });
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
          setRepoOverride(s.step === "ready" && s.status === "done" ? "ready" : s.status === "failed" ? "failed" : "warming");
          setWarmStepLabel(s.status === "running" ? `${STEP_LABEL[s.step] ?? s.step}…` : undefined);
          if (s.status !== "running") log("warmup", `${STEP_LABEL[s.step] ?? s.step}${s.status === "failed" ? " failed" : ""}`, s.ms, s.status === "failed");
          setWarmSteps((prev) => {
            const i = prev.findIndex((x) => x.step === s.step);
            if (i === -1) return [...prev, s];
            const next = [...prev];
            next[i] = s;
            return next;
          });
          break;
        }
        case "prompt_ready":
          setPromptMs(Math.round(performance.now() - (clickRef.current ?? performance.now())));
          log("prompt", "Prompt ready (server-side)", e.ms);
          lastInput.current = Date.now();
          void refreshView();
          break;
        case "step_completed":
          setCompleted((m) => new Map(m).set(String(e.step), { skipped: !!e.skipped }));
          log("step", `${e.skipped ? "Skipped" : "Completed"}: ${e.title}`);
          break;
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
        case "error":
          log("error", String(e.message), undefined, true);
          setPhase({ kind: "error", message: String(e.message) });
          break;
        case "session_ended":
          sessionRef.current = null;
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
    [log, refreshView],
  );

  const start = useCallback(
    async (retry = false) => {
      if (clickRef.current === null) {
        clickRef.current = performance.now();
        setClickAt(clickRef.current);
      }
      setPhase((p) => (p.kind === "busy" ? p : { kind: "starting" }));
      const fail = (message: string, signIn?: boolean) => {
        setPhase({ kind: "error", message, signIn });
        clickRef.current = null;
        setClickAt(null);
      };
      let res: Response;
      try {
        res = await fetch("/api/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo: `${owner}/${repo}`, turnstile: captcha ?? undefined, retry }),
        });
      } catch {
        return fail("Couldn't reach archil.run. Check your connection and try again.");
      }
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        if (res.status === 429 && body.busy) {
          setPhase({ kind: "busy" });
          setTimeout(() => void start(true), 5000);
          return;
        }
        return fail(body.error ?? "Could not start a session.", !!body.signIn);
      }
      // NDJSON: warm-up steps, disks, then prompt_ready.
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let ready = false;
      let failed = false;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const raw = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (!raw) continue;
            const l = JSON.parse(raw);
            if (l.t === "error") {
              failed = true;
              fail(l.message);
            } else if (l.t === "ev") {
              const e = l.e as SessionEvent;
              if (e.type === "session_started" && !sessionRef.current) {
                sessionRef.current = e.session;
                setPhase({ kind: "live", sessionId: e.session });
              }
              if (e.type === "prompt_ready") ready = true;
              if (e.type === "error") failed = true;
              onEvent(e);
            }
          }
        }
      } catch {
        /* handled below */
      }
      if (!ready && !failed) fail("Lost the connection while setting up. Try again.");
    },
    [owner, repo, captcha, onEvent],
  );

  const api = useCallback(async (path: string, init?: RequestInit) => {
    const id = sessionRef.current;
    if (!id) return null;
    const r = await fetch(`/api/session/${id}/${path}`, init).catch(() => null);
    const body = r ? await r.json().catch(() => ({})) : { error: "Network error" };
    if (r?.status === 410 && body.ended) onEvent(body.ended);
    for (const e of (body.events as SessionEvent[] | undefined) ?? []) onEvent(e);
    return { ok: !!r?.ok, body };
  }, [onEvent]);

  const end = useCallback(
    async (reason: "user" | "idle" | "hard_cap" = "user") => {
      const r = await api(`end?reason=${reason}`, { method: "POST" });
      // The server labels only user/disconnect; idle and hard-cap ends come from the timers below.
      if (r?.ok && reason !== "user") setPhase((p) => (p.kind === "ended" ? { kind: "ended", summary: { ...p.summary, reason } } : p));
    },
    [api],
  );

  // Leaving the page ends the session (the server's sweep is the backstop).
  useEffect(() => {
    const onHide = () => {
      if (sessionRef.current) navigator.sendBeacon(`/api/session/${sessionRef.current}/end?reason=disconnect`);
    };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      onHide();
    };
  }, []);

  // Idle and time limits, mirrored client-side so the summary shows up on time.
  useEffect(() => {
    if (!canRun) return;
    const startedAt = Date.now();
    const id = setInterval(() => {
      if (Date.now() - startedAt > HARD_CAP_MS) void end("hard_cap");
      else if (Date.now() - lastInput.current > IDLE_MS) void end("idle");
    }, 15_000);
    return () => clearInterval(id);
  }, [canRun, end]);

  const reset = () => {
    clickRef.current = null;
    sessionRef.current = null;
    lastChanged.current = 0;
    setClickAt(null);
    setPromptMs(null);
    setWarmSteps([]);
    setCompleted(new Map());
    setChanged([]);
    setChangedCount(0);
    setLiveForks(0);
    setTree(undefined);
    setTimeline([]);
    setRepoOverride(null);
    setDrawer(null);
    setScratch({ status: "none" });
    setVms([]);
    setVmTotals({ count: 0, ms: 0, usd: 0 });
    setPhase({ kind: "idle" });
    void refreshView();
  };

  const m = view.serverless?.manifest;
  const repoStatus = view.serverless?.status ?? "cold";
  const elapsed = promptMs !== null ? promptMs : clickAt !== null ? now - clickAt : null;
  const step = currentStep(tour, completed);
  const coldOverlay = live && warmSteps.length > 0 && promptMs === null;

  const disk: DiskState = useMemo(
    () => ({
      scratch,
      repoDiskName: repoDiskName ?? view.serverless?.diskName,
      vms,
      vmTotals,
      repo: {
        status: repoOverride ?? repoStatus,
        sha: m?.sha,
        sizeBytes: m?.sizeBytes,
        fileCount: m?.fileCount,
        packageCount: m?.packageCount,
        installMs: m?.installMs,
        warmStep: warmStepLabel,
      },
      liveForks,
      changed,
      changedCount,
      tree,
      timeline,
    }),
    [scratch, repoDiskName, view.serverless?.diskName, vms, vmTotals, repoOverride, repoStatus, m, warmStepLabel, liveForks, changed, changedCount, tree, timeline],
  );

  const revealValues = {
    forkTime: "about a second",
    packages: m ? fmtNum(m.packageCount) : "…",
    installTime: m ? fmtMs(m.installMs) : "…",
  };

  const run = (cmd: string) => {
    lastInput.current = Date.now();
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
        {view.behind && <span className="hidden rounded bg-warn/15 px-2 py-0.5 text-xs text-warn sm:inline">{view.refreshing ? "new commits · updating the disk" : "a few commits behind"}</span>}
        {m && (
          <span className="hidden items-center gap-1 text-xs text-faint md:inline-flex">
            <Zap className="size-3 text-run" aria-hidden />
            <span title={setupNote(m) ?? undefined}>{preinstalled(m)}</span> · {fmtBytes(m.sizeBytes)}
          </span>
        )}
        <div className="ml-auto flex items-center gap-3">
          {elapsed !== null && <Timer ms={elapsed} done={promptMs !== null} />}
          {live && (
            <button
              onClick={() => void end("user")}
              className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md border border-line px-3 text-xs text-stone-300 transition-colors duration-150 hover:border-bad/60 hover:text-fg"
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

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[300px_minmax(0,1fr)_360px] xl:grid-cols-[320px_minmax(0,1fr)_420px]">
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
            onSkip={(id) => void api("skip", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ step: id }) })}
          />
        </aside>

        {/* Center: terminal */}
        <section className={`${col("terminal")} relative min-h-0 flex-col bg-ink`} aria-label="Terminal">
          {live && m && <SetupBanner m={m} />}
          {live && promptMs !== null && step?.command && (
            <div className="flex shrink-0 items-center gap-3 border-b border-line bg-card/60 px-3 py-2">
              <span className="shrink-0 text-[11px] font-medium uppercase tracking-wider text-run">Next</span>
              <span className="hidden shrink-0 truncate text-xs text-stone-300 xl:inline">{step.title}</span>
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
            {sessionId && (
              <div className="absolute inset-0">
                <Terminal
                  ref={termRef}
                  sessionId={sessionId}
                  ready={promptMs !== null}
                  repo={{ owner, name: repo }}
                  onEvent={onEvent}
                  onExit={() => void end("user")}
                  onGone={() => void api("end", { method: "POST" })}
                  onActivity={() => (lastInput.current = Date.now())}
                />
              </div>
            )}
            {live && sessionId && promptMs !== null && !coldOverlay && <AskClaude sessionId={sessionId} repoName={`${owner}/${repo}`} term={termRef} onEvent={onEvent} />}
            {coldOverlay && (
              <div className="absolute inset-0 overflow-auto bg-ink/95 p-8">
                <WarmupList steps={warmSteps} labels={STEP_LABEL} />
              </div>
            )}
            {live && !coldOverlay && promptMs === null && (
              <Centered>
                <Loader2 className="size-5 text-run motion-safe:animate-spin" aria-hidden />
                <p className="mt-3 text-sm text-stone-300">Creating your own Archil disk…</p>
                <p className="mt-1 text-xs text-faint">No machine to boot: each command will get its own VM.</p>
              </Centered>
            )}
            {phase.kind === "idle" && <StartCard view={view} onStart={() => void start()} canStart={!turnstileEnabled || !!captcha} turnstile={<Turnstile onToken={setCaptcha} />} />}
            {(phase.kind === "starting" || phase.kind === "busy") && (
              <Centered>
                <Loader2 className="size-5 text-run motion-safe:animate-spin" aria-hidden />
                <p className="mt-3 text-sm text-dim">{phase.kind === "busy" ? "archil.run is busy right now. Retrying every few seconds…" : "Starting…"}</p>
              </Centered>
            )}
            {phase.kind === "error" && (
              <Centered>
                <p className="text-bad">{phase.message}</p>
                {phase.signIn && (
                  <a
                    href={`/api/auth/signin?callbackUrl=${encodeURIComponent(`/${owner}/${repo}`)}`}
                    className="mt-4 rounded-md bg-fg px-4 py-2 text-sm font-medium text-ink transition-colors hover:bg-stone-200"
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

        {/* Right: what the Archil disks are doing */}
        <aside className={`${col("disk")} min-h-0 flex-col border-line bg-bg lg:border-l`} aria-label="Archil disk">
          <DiskPanel
            disk={disk}
            canInspect={canRun}
            drawer={drawer}
            onDiff={async (path) => {
              setDrawer({ kind: "diff", path });
              const r = await api(`diff?path=${encodeURIComponent(path)}`);
              const b = r?.body ?? { error: "Couldn't read that diff." };
              setDrawer((d) => (d?.kind === "diff" && d.path === path ? { kind: "diff", path, status: b.status, text: b.text, error: r?.ok ? undefined : b.error, truncated: !!b.truncated } : d));
            }}
            onLog={async () => {
              // A setup that worked (and didn't come from the repo's own file) can be pinned: offer it as .archil.json.
              const config = m && m.installOk && m.setupBy !== "config" && m.installCommand ? toArchilConfig(m, tour) : undefined;
              setDrawer({ kind: "log", config });
              const r = await api("install-log");
              setDrawer((d) => (d?.kind === "log" ? { kind: "log", config, text: r?.body?.text, error: r?.ok ? undefined : "Couldn't read the install log." } : d));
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
    <span className={`inline-flex items-center gap-1.5 font-mono text-sm tabular-nums ${done ? "text-run" : "text-stone-300"}`} aria-live={done ? "polite" : "off"}>
      <TimerIcon className="size-3.5" aria-hidden />
      {(ms / 1000).toFixed(2)}s{done && <span className="hidden sm:inline"> to prompt</span>}
    </span>
  );
}

function StartCard({ view, onStart, canStart, turnstile }: { view: RepoView; onStart: () => void; canStart: boolean; turnstile: React.ReactNode }) {
  const status = view.serverless?.status ?? "cold";
  const m = view.serverless?.manifest;
  const error = view.serverless?.error;
  const ready = status === "ready";
  return (
    <Centered>
      <div className="w-full max-w-md">
        <div className="rounded-lg border border-line bg-card/50 p-3 text-left">
          <span className="flex items-center gap-1.5 text-sm font-medium text-fg">
            <Cpu className="size-4 text-run" aria-hidden />
            Serverless terminal
          </span>
          <span className="mt-1 block text-[12px] leading-snug text-dim">
            Every command boots a fresh VM with this repo&apos;s Archil disk attached, runs, and is gone. Nothing runs between commands.
          </span>
          <a href="/compare" target="_blank" className="mt-2 inline-block text-[11px] text-run hover:underline">
            Why not a long-running sandbox? →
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
            ? `On its own Archil disk: ${preinstalled(m)}. You get a terminal in about a second.`
            : status === "warming"
              ? "Someone is warming this repo up right now. You'll join in."
              : "First visit: we set the repo up on an Archil disk once: clone, install, build (15 s to a few minutes)."}
        </p>
        {ready && m && m.setupBy === "config" && (
          <p className="mt-3 text-xs text-faint">
            Set up from this repo&apos;s own <code className="font-mono text-dim">.archil.json</code>.
          </p>
        )}
        {ready && m && m.installOk && m.setupBy !== "config" && m.installCommand && (
          <div className="mt-4 flex justify-center">
            <PinConfig compact config={toArchilConfig(m, view.tour)} />
          </div>
        )}
        {ready && m && setupNote(m) && (
          <p className="mt-3 rounded-md border border-warn/30 bg-warn/[0.06] px-3 py-2 text-left text-xs leading-relaxed text-warn/90">
            {setupNote(m)}
            {m.setupReason && <span className="mt-1 block text-warn">Why: {m.setupReason}</span>}
          </p>
        )}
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
                  <span className={s ? "text-stone-200" : "text-faint"}>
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
        {steps && <p className="mt-1 text-sm text-stone-300">Test drive: {steps} steps done.</p>}
        {s.vms != null && (
          <p className="mt-1 text-sm text-stone-300">
            {s.vms} VM{s.vms === 1 ? "" : "s"} booted, {fmtMs(s.vmMs ?? 0)} of compute, ≈ ${(s.usd ?? 0).toFixed(4)}. Nothing was running between your commands.
          </p>
        )}
        <p className="mt-2 text-sm text-dim">
          {REASON_TEXT[s.reason] ?? s.reason} Your disk is deleted; the repo disk stays ready for the next person.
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

/** What's already on the repo disk: package count for Node/Python, else the language set up and built by Claude. */
function preinstalled(m: { packageCount: number; language?: string; installOk: boolean }): string {
  if (m.packageCount > 0) return `${fmtNum(m.packageCount)} packages pre-installed`;
  if (m.language) return m.installOk ? `${m.language.split(" (")[0]} toolchain and build ready` : "code only, not built";
  return "Code ready";
}

/** Why a repo isn't built: Claude's own reason when it judged the repo can't work here, else that setup failed. */
function setupNote(m: { setupBy?: string; installOk: boolean; setupSummary?: string; installCommand?: string | null; setupAttempts?: number }): string | null {
  if (m.installOk || (m.setupBy !== "claude" && !m.installCommand)) return null;
  const s = m.setupSummary ?? "";
  if (s.startsWith("Not set up: ")) return `Can't build here: ${s.slice("Not set up: ".length)} You can still browse and read the code.`;
  const tries = m.setupAttempts && m.setupAttempts > 1 ? ` after ${m.setupAttempts} attempts` : "";
  return `Setup didn't succeed${tries}, so the project isn't built and build or test commands may fail. The code is all here; the install log (right panel) has the full output.`;
}

/** Above the terminal while a session runs on a repo that isn't built: why, so failing commands aren't a surprise. */
function SetupBanner({ m }: { m: NonNullable<RepoView["serverless"]>["manifest"] & object }) {
  const [open, setOpen] = useState(true);
  const note = setupNote(m);
  if (!note || !open) return null;
  return (
    <div role="status" className="flex shrink-0 gap-2.5 border-b border-warn/30 bg-warn/[0.07] px-3 py-2.5 text-xs leading-relaxed text-warn/90">
      <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
      <div className="min-w-0 flex-1">
        <p>{note}</p>
        {m.setupReason && <p className="mt-1 text-warn">Why: {m.setupReason}</p>}
        {m.setupError && <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words font-mono text-[11px] text-warn/75">{m.setupError}</pre>}
      </div>
      <button onClick={() => setOpen(false)} aria-label="Dismiss" className="-m-1 size-6 shrink-0 cursor-pointer rounded p-1 text-warn/70 transition-colors hover:bg-warn/10 hover:text-warn">
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">{children}</div>;
}
