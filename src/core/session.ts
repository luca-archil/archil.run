/**
 * Full-machine sessions: one long-running sandbox per visitor, with the repo's Archil disk (the same named disk
 * serverless uses) mounted read-only and an overlay for the visitor's changes → PTY shell as uid 1000 → stream through
 * the orchestrator. Every byte and every Archil operation passes through here (SPEC §3 rule 1).
 */
import type { Sandbox, SandboxProcess } from "disk";
import { randomBytes } from "node:crypto";
import { assertOwnedDiskId, createOwnedSandbox, destroyOwned, sandboxName } from "./archil.js";
import { config } from "./config.js";
import { SessionEvents } from "./events.js";
import { UserFacingError, type RepoRef } from "./github.js";
import { sandboxImageId } from "./image.js";
import { bashrc, type Manifest } from "./manifest.js";
import { MarkerParser } from "./markers.js";
import { egressPolicy } from "./network.js";
import { store, type ServerlessRepo } from "./store.js";
import { warmupDisk } from "./serverless/warmup.js";
import {
  asVisitor,
  changesFromUpper,
  machineSetupScript,
  machineShellCommand,
  META_SUBDIR,
  q as shq,
  VM_ENV_OVERRIDES,
  VM_REPO,
  WORKDIR,
} from "./serverless/scripts.js";
import { commandMatches, ensureTour, tourForMode, type Tour } from "./tour.js";

const SCROLLBACK_BYTES = 64 * 1024;
const STATS_EVERY_MS = 15_000;
const CPU_ABUSE_MS = 5 * 60_000;
const MAX_CHANGED_PATHS = 100;

export interface ChangedPath {
  /** Two-letter git porcelain status, e.g. " M", "??", "A ". */
  status: string;
  path: string;
}

export type EndReason = "user" | "idle" | "hard_cap" | "disconnect" | "cpu_abuse" | "error" | "shutdown" | "shell_exit";

export type SessionMode = "machine" | "serverless";

/** What the server and views need from a session, in either mode. */
export interface LiveSession {
  readonly id: string;
  readonly ref: RepoRef;
  readonly mode: SessionMode;
  readonly events: SessionEvents;
  readonly startedAt: number;
  readonly sandbox?: Sandbox;
  /** The repo's Archil disk this session mounts (read-only). Retired disks are kept while any session mounts them. */
  readonly repoDiskId?: string;
  ended: boolean;
  commands: number;
  onData(fn: (s: string) => void): () => void;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): Promise<void>;
  end(reason: EndReason): Promise<void>;
  skipStep(id: string): void;
  diff(path: string): Promise<{ path: string; status: string; text: string; truncated: boolean }>;
  peekInstallLog(): Promise<string>;
}

const live = new Map<string, LiveSession>();
export function getSession(id: string) {
  return live.get(id);
}
export function liveSessions() {
  return [...live.values()];
}
export function registerLive(s: LiveSession) {
  live.set(s.id, s);
}
export function unregisterLive(id: string) {
  live.delete(id);
}

export interface StartOptions {
  user?: string;
  cols?: number;
  rows?: number;
  gallery?: boolean;
  /** Pre-created event channel, so callers can subscribe before warm-up/fork events fire. */
  events?: SessionEvents;
}

export function newSessionId() {
  return "s_" + randomBytes(9).toString("base64url");
}

export class Session implements LiveSession {
  readonly mode = "machine" as const;
  readonly events: SessionEvents;
  readonly startedAt = performance.now();
  sandbox?: Sandbox;
  manifest?: Manifest;
  repo?: ServerlessRepo;
  repoDiskId?: string;
  promptReadyMs?: number;
  ended = false;
  endReason?: EndReason;
  commands = 0;
  changedFiles = 0;
  changedPaths: ChangedPath[] = [];
  tour?: Tour;
  readonly completedSteps = new Set<string>();

  private proc?: SandboxProcess;
  private parser = new MarkerParser();
  private decoder = new TextDecoder();
  private scrollback = "";
  private dataListeners = new Set<(s: string) => void>();
  private lastHistory = -1;
  private commandStartedAt?: number;
  private idleTimer?: NodeJS.Timeout;
  private hardTimer?: NodeJS.Timeout;
  private statsTimer?: NodeJS.Timeout;
  private hotSince?: number;
  private endPromise?: Promise<void>;
  private sampleSoon?: NodeJS.Timeout;
  private sampling = false;

  constructor(readonly id: string, readonly ref: RepoRef, private opts: StartOptions) {
    this.events = opts.events ?? new SessionEvents(id);
  }

  /** Create and register a session synchronously; `ready` resolves once the shell is attached. */
  static launch(ref: RepoRef, opts: StartOptions = {}): { session: Session; ready: Promise<Session> } {
    if (config.killSwitch) throw new UserFacingError("archil.run is paused right now. Try again later.");
    const s = new Session(opts.events?.session ?? newSessionId(), ref, opts);
    live.set(s.id, s);
    const ready = s.boot().then(
      () => s,
      async (e) => {
        s.events.emitEvent("error", { message: e instanceof UserFacingError ? e.message : "Session failed to start" });
        if (!(e instanceof UserFacingError)) console.error(`[${s.id}] boot failed:`, e);
        await s.end("error");
        throw e;
      },
    );
    return { session: s, ready };
  }

  static async start(ref: RepoRef, opts: StartOptions = {}): Promise<Session> {
    return Session.launch(ref, opts).ready;
  }

  private async boot() {
    const ev = this.events;
    ev.emitEvent("session_started", { repo: this.ref.key, mode: "machine" });
    store.putSession({ id: this.id, repo: this.ref.key, user: this.opts.user, startedAt: new Date().toISOString(), commands: 0, mode: "machine" });
    const image = sandboxImageId(); // usually cached; built once per image/size

    // Cold path: put the repo on its Archil disk first (joins an in-flight warm-up). Same disk as serverless.
    let repo = store.getRepo(this.ref.key)?.serverless;
    if (!repo || repo.status !== "ready" || !repo.diskId) {
      store.putSession({ ...store.getSession(this.id)!, cold: true });
      repo = await warmupDisk(this.ref, { gallery: this.opts.gallery, onStep: (s) => ev.emitEvent("warmup_step", { ...s, mode: "serverless" }) });
    }
    this.repo = repo;
    this.manifest = repo.manifest;
    this.repoDiskId = repo.diskId!;
    assertOwnedDiskId(this.repoDiskId);
    store.patchRepo(this.ref.key, { lastVisitAt: new Date().toISOString() });
    store.putSession({ ...store.getSession(this.id)!, installMsSaved: repo.manifest?.installOk ? repo.manifest.installMs : 0 });
    if (this.ended) return;
    void ensureTour(this.ref).then((t) => {
      if (!t || this.ended) return;
      this.tour = tourForMode(t, "machine");
      this.events.emitEvent("tour_ready", { tour: this.tour });
      if (this.promptReadyMs !== undefined) this.checkSteps({ prompt: true });
    });
    ev.emitEvent("disk_attached", { role: "repo", disk: repo.diskName, read_only: true, bytes: repo.manifest?.sizeBytes, files: repo.manifest?.fileCount });
    if (repo.tree?.length) ev.emitEvent("disk_tree", { entries: repo.tree, total_bytes: repo.tree.reduce((a, e) => a + e.bytes, 0) });

    // Your own sandbox, booted from the snapshot image, with the repo disk mounted read-only (shared by every visitor).
    // Server-side backstops: onTimeout "delete" at the hard cap / idle TTL, even if the orchestrator dies.
    const t0 = performance.now();
    const sb = await createOwnedSandbox("session", this.ref.key, {
      name: sandboxName("s", this.ref.key),
      imageId: await image,
      vcpuCount: config.vcpu,
      memSizeMiB: config.memMiB,
      maxTtlSeconds: config.sessionHardCapSec + 60,
      idleTtlSeconds: config.sessionIdleSec + 120,
      onTimeout: "delete",
      network: egressPolicy(),
      mounts: [{ disk: this.repoDiskId, readOnly: true, path: VM_REPO }],
      labels: { session: this.id.slice(2, 40).toLowerCase().replace(/[^a-z0-9-]/g, "-") },
    });
    this.sandbox = sb;
    store.putSession({ ...store.getSession(this.id)!, sandboxId: sb.id });
    ev.emitEvent("sandbox_booted", { sandbox: sb.name, disk: repo.diskName, ms: Math.round(performance.now() - t0) });
    if (this.ended) {
      // Ended while the create call was in flight: end() ran before the sandbox existed, so delete it here.
      await this.endPromise;
      if (!store.getOwned(sb.id)?.deletedAt) await destroyOwned(sb.id).catch((e) => console.error(`[${this.id}] late sandbox cleanup failed:`, (e as Error).message));
      return;
    }

    // Overlay + rc file (as root), then the visitor's shell (uid 1000).
    const t1 = performance.now();
    const env = {
      ...(repo.manifest?.env ?? {}),
      ...VM_ENV_OVERRIDES,
      PATH: `${VM_REPO}/${META_SUBDIR}/bin:${repo.manifest?.env?.PATH ?? "$PATH"}`,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "*",
    };
    const setup = await sb.exec(machineSetupScript({ bashrc: bashrc(env), setup: repo.vmSetup }), { cwd: "/", timeoutSeconds: 60 });
    if (!setup.stdout.includes("setup-ok")) throw new Error(`sandbox setup failed (exit ${setup.exitCode}): ${(setup.stderr || setup.stdout).trim().slice(-300)}`);
    this.proc = await sb.run(machineShellCommand(), {
      terminal: { cols: this.opts.cols ?? 120, rows: this.opts.rows ?? 32 },
      cwd: WORKDIR,
      collectOutput: false,
    });
    ev.emitEvent("sandbox_started", { sandbox: sb.name, ms: Math.round(performance.now() - t1) });
    void this.pump();

    this.resetIdle();
    this.hardTimer = setTimeout(() => void this.end("hard_cap"), config.sessionHardCapSec * 1000);
    this.statsTimer = setInterval(() => void this.sampleStats(), STATS_EVERY_MS);
  }

  private async pump() {
    const proc = this.proc!;
    try {
      for await (const chunk of proc.output) {
        this.onChunk(this.decoder.decode(chunk.data, { stream: true }));
      }
      if (!this.ended) void this.end("shell_exit");
    } catch (e) {
      if (!this.ended) {
        this.events.emitEvent("error", { message: "terminal stream closed" });
        void this.end("error");
      }
    }
  }

  private onChunk(raw: string) {
    const { text, markers } = this.parser.push(raw);
    for (const m of markers) {
      if (this.promptReadyMs === undefined) {
        this.promptReadyMs = Math.round(performance.now() - this.startedAt);
        this.lastHistory = m.historyNumber;
        this.events.emitEvent("prompt_ready", { ms: this.promptReadyMs, cwd: m.cwd });
        store.putSession({ ...store.getSession(this.id)!, promptReadyMs: this.promptReadyMs });
        this.checkSteps({ prompt: true });
        this.scheduleSample(0);
      } else if (m.historyNumber !== this.lastHistory) {
        this.lastHistory = m.historyNumber;
        this.commands++;
        const duration = this.commandStartedAt ? Math.round(performance.now() - this.commandStartedAt) : undefined;
        this.events.emitEvent("command_finished", { exit_code: m.exitCode, cwd: m.cwd, duration_ms: duration, count: this.commands });
        // m.command stays in memory: used for step checks, never emitted or logged.
        this.checkSteps({ command: m.command, exitCode: m.exitCode });
        this.scheduleSample(300);
      }
      this.commandStartedAt = undefined;
    }
    if (text) {
      this.scrollback = (this.scrollback + text).slice(-SCROLLBACK_BYTES);
      for (const l of this.dataListeners) l(text);
    }
  }

  /** Terminal output (markers stripped). Replays scrollback to the new listener first. */
  onData(fn: (s: string) => void): () => void {
    if (this.scrollback) fn(this.scrollback);
    this.dataListeners.add(fn);
    return () => this.dataListeners.delete(fn);
  }

  async write(data: string) {
    if (this.ended || !this.proc) return;
    this.resetIdle();
    if (this.commandStartedAt === undefined && /[\r\n]/.test(data)) this.commandStartedAt = performance.now();
    await this.proc.sendInput(data);
  }

  async resize(cols: number, rows: number) {
    if (this.ended || !this.proc) return;
    const c = Math.max(10, Math.min(500, Math.floor(cols)));
    const r = Math.max(4, Math.min(200, Math.floor(rows)));
    await this.proc.resize({ cols: c, rows: r }).catch(() => {});
  }

  private resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.end("idle"), config.sessionIdleSec * 1000);
  }

  // ---------- guided tour ----------

  private checkSteps(e: { prompt?: true; command?: string; exitCode?: number; changed?: number }) {
    if (!this.tour) return;
    for (const step of this.tour.steps) {
      if (this.completedSteps.has(step.id)) continue;
      const c = step.check;
      const done =
        (c.kind === "prompt" && e.prompt) ||
        (c.kind === "command" && e.command !== undefined && commandMatches(c, e.command, e.exitCode ?? 0)) ||
        (c.kind === "file_changed" && (e.changed ?? 0) > 0);
      if (done) {
        this.completeStep(step.id, false);
        // One command completes at most one step (the earliest matching), so `ls node_modules` doesn't also tick "ls -la".
        if (e.command !== undefined) return;
      }
    }
  }

  private completeStep(id: string, skipped: boolean) {
    const step = this.tour?.steps.find((s) => s.id === id);
    if (!step || this.completedSteps.has(id)) return;
    this.completedSteps.add(id);
    this.events.emitEvent("step_completed", {
      step: id,
      title: step.title,
      skipped,
      done: this.completedSteps.size,
      total: this.tour!.steps.length,
    });
  }

  skipStep(id: string) {
    if (!this.ended) this.completeStep(id, true);
  }

  // ---------- disk sampling ----------

  /** Debounced sample shortly after a command finishes, so the disk panel reacts in ~1 s. */
  private scheduleSample(delayMs: number) {
    clearTimeout(this.sampleSoon);
    this.sampleSoon = setTimeout(() => void this.sampleStats(), delayMs);
  }

  private liveForks() {
    return liveSessions().filter((s) => s !== this && s.mode === "machine" && s.ref.key === this.ref.key && s.sandbox && !s.ended).length;
  }

  private async sampleStats() {
    if (this.ended || !this.sandbox || this.sampling) return;
    this.sampling = true;
    try {
      const r = await this.sandbox.exec(`echo "$(cut -d' ' -f1 /proc/loadavg) $(nproc)"; ${asVisitor(changesFromUpper)}`, { cwd: "/", timeoutSeconds: 15 });
      const [first, ...rest] = r.stdout.split("\n");
      const [load1, cpus] = first.trim().split(/\s+/).map(Number);
      const baseline = new Set(this.repo?.baselineStatus ?? []);
      this.changedPaths = rest
        .filter((l) => l.length > 3 && !baseline.has(l))
        .slice(0, MAX_CHANGED_PATHS)
        .map((l) => ({ status: l.slice(0, 2), path: l.slice(3) }));
      this.changedFiles = this.changedPaths.length;
      this.events.emitEvent("disk_stats", {
        changed_files: this.changedFiles,
        changed: this.changedPaths,
        live_forks: this.liveForks(),
        load1,
        cpus,
      });
      this.checkSteps({ changed: this.changedFiles });
      // Abuse guard: sustained full CPU for 5 minutes ends the session.
      if (load1 >= cpus * 0.95) {
        this.hotSince ??= Date.now();
        if (Date.now() - this.hotSince > CPU_ABUSE_MS) void this.end("cpu_abuse");
      } else {
        this.hotSince = undefined;
      }
    } catch {
      /* sampling is best-effort */
    } finally {
      this.sampling = false;
    }
  }

  /** Diff of one changed file. Only paths currently in the changed list are accepted. */
  async diff(path: string): Promise<{ path: string; status: string; text: string; truncated: boolean }> {
    if (this.ended || !this.sandbox) throw new UserFacingError("Session ended.");
    const entry = this.changedPaths.find((c) => c.path === path);
    if (!entry) throw new UserFacingError("That file isn't in your changed list.");
    this.resetIdle();
    const p = shq(entry.path);
    const cmd =
      entry.status === "??"
        ? `cd ${WORKDIR} && if [ -d ${p} ]; then find ${p} -maxdepth 2 | head -50; else head -c 40000 -- ${p}; fi`
        : `cd ${WORKDIR} && git --no-pager diff --no-color --no-ext-diff HEAD -- ${p} | head -c 40000`;
    const r = await this.sandbox.exec(asVisitor(cmd), { cwd: "/", timeoutSeconds: 10 });
    return { path: entry.path, status: entry.status, text: r.stdout, truncated: r.stdout.length >= 40000 };
  }

  /** Tail of the warm-up's install log, read from the mounted repo disk. */
  async peekInstallLog(): Promise<string> {
    if (this.ended || !this.sandbox) throw new UserFacingError("Session ended.");
    const r = await this.sandbox.exec(asVisitor(`tail -c 20000 ${VM_REPO}/${META_SUBDIR}/install.log 2>/dev/null || echo "(no install log)"`), {
      cwd: "/",
      timeoutSeconds: 10,
    });
    return r.stdout;
  }

  /** Idempotent. Kills the shell, records stats, deletes the sandbox. */
  end(reason: EndReason): Promise<void> {
    if (this.endPromise) return this.endPromise;
    this.ended = true;
    this.endReason = reason;
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
    clearInterval(this.statsTimer);
    clearTimeout(this.sampleSoon);
    this.endPromise = (async () => {
      if (this.sandbox && reason !== "error") await this.sampleStats();
      await this.proc?.kill().catch(() => {});
      if (this.sandbox) {
        const t0 = performance.now();
        try {
          await destroyOwned(this.sandbox.id);
          this.events.emitEvent("sandbox_stopped", { sandbox: this.sandbox.name, ms: Math.round(performance.now() - t0) });
        } catch (e) {
          // Archil still deletes it at its TTL (onTimeout=delete); log loudly.
          console.error(`[${this.id}] failed to delete sandbox ${this.sandbox.name}:`, (e as Error).message);
        }
      }
      const durationMs = Math.round(performance.now() - this.startedAt);
      this.events.emitEvent("session_ended", {
        reason,
        duration_ms: durationMs,
        commands: this.commands,
        changed_files: this.changedFiles,
        install_ms_saved: this.manifest?.installOk ? this.manifest.installMs : 0,
      });
      const rec = store.getSession(this.id);
      if (rec) {
        store.putSession({ ...rec, endedAt: new Date().toISOString(), endReason: reason, commands: this.commands, filesChanged: this.changedFiles });
      }
      live.delete(this.id);
    })();
    return this.endPromise;
  }

}

/** End every live session (orchestrator shutdown). */
export async function endAllSessions(reason: EndReason = "shutdown") {
  await Promise.allSettled(liveSessions().map((s) => s.end(reason)));
}

/**
 * After a crash: delete session forks we created that no live session owns. Uses only IDs from OUR
 * store, through the ownership guard; never lists sandboxes.
 */
export async function reapOrphanedSessionForks(): Promise<number> {
  const liveIds = new Set(liveSessions().map((s) => s.sandbox?.id).filter(Boolean));
  let n = 0;
  for (const o of store.liveOwned()) {
    if (o.role !== "session" || liveIds.has(o.id)) continue;
    try {
      await destroyOwned(o.id);
      n++;
    } catch (e) {
      console.error(`reap ${o.name} failed:`, (e as Error).message);
    }
  }
  return n;
}
