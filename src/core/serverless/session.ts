/**
 * Serverless session: no sandbox. The visitor gets a terminal whose line editor runs here in the
 * orchestrator; each submitted command is ONE streamed `exec` (a fresh microVM) with:
 *   /mnt/archil/repo  the repo's Archil disk, read-only, shared by every visitor
 *   /mnt/archil/me    the visitor's own Archil disk, read-write (created for this session, deleted at the end)
 * See scripts.ts for how edits, cwd and env persist between VMs.
 *
 * While a command runs, keystrokes go straight to its PTY (so REPLs, prompts and Ctrl-C work).
 * Command text stays in memory (step checks); it's never logged or put in an event (SPEC §6).
 */
import type { SandboxProcess } from "disk";
import { archil, assertOwnedDiskId, createOwnedDisk, destroyOwnedDisk, diskName } from "../archil.js";
import { config } from "../config.js";
import { SessionEvents } from "../events.js";
import { UserFacingError, type RepoRef } from "../github.js";
import { MarkerParser, type PromptMarker } from "../markers.js";
import { egressPolicy } from "../network.js";
import { liveSessions, newSessionId, registerLive, unregisterLive, type EndReason, type LiveSession, type StartOptions } from "../session.js";
import { store, type ServerlessRepo } from "../store.js";
import { commandMatches, ensureTour, tourForMode, type Tour } from "../tour.js";
import { commandScript, diffScript, META_SUBDIR, VISITOR_UID, VM_REPO, WORKDIR } from "./scripts.js";
import { gcRetiredDisks, warmupDisk } from "./warmup.js";

const SCROLLBACK_BYTES = 64 * 1024;
/** Archil list price per serverless call at the default size (docs: $0.05 per 1,000). */
export const USD_PER_CALL = 0.05 / 1000;

const C = { reset: "\x1b[0m", dim: "\x1b[2m", green: "\x1b[32m", blue: "\x1b[34m", cyan: "\x1b[36m", red: "\x1b[31m" };

interface ChangedPath {
  status: string;
  path: string;
}

export class ServerlessSession implements LiveSession {
  readonly mode = "serverless" as const;
  readonly events: SessionEvents;
  readonly startedAt = performance.now();
  readonly sandbox = undefined;
  ended = false;
  endReason?: EndReason;
  commands = 0;
  changedFiles = 0;
  changedPaths: ChangedPath[] = [];
  vms = 0;
  vmMs = 0;
  promptReadyMs?: number;
  repoDiskId?: string;
  scratchDiskId?: string;

  private repo?: ServerlessRepo;
  private tour?: Tour;
  private completed = new Set<string>();
  private cols: number;
  private rows: number;
  private cwd = WORKDIR;
  private n = 0;
  // line editor
  private ready = false;
  private line = "";
  private cursor = 0;
  private history: string[] = [];
  private histIdx = -1;
  private typeahead = "";
  // running command
  private running?: SandboxProcess;
  /** The user's command has exited (early marker); the VM is only saving state now. */
  private cmdDone = false;
  private busy = false;
  // output
  private scrollback = "";
  private listeners = new Set<(s: string) => void>();
  private idleTimer?: NodeJS.Timeout;
  private hardTimer?: NodeJS.Timeout;
  private endPromise?: Promise<void>;

  constructor(readonly id: string, readonly ref: RepoRef, private opts: StartOptions) {
    this.events = opts.events ?? new SessionEvents(id);
    this.cols = opts.cols ?? 120;
    this.rows = opts.rows ?? 32;
  }

  static launch(ref: RepoRef, opts: StartOptions = {}): { session: ServerlessSession; ready: Promise<ServerlessSession> } {
    if (config.killSwitch) throw new UserFacingError("archil.run is paused right now. Try again later.");
    const s = new ServerlessSession(opts.events?.session ?? newSessionId(), ref, opts);
    registerLive(s);
    const ready = s.boot().then(
      () => s,
      async (e) => {
        s.events.emitEvent("error", { message: e instanceof UserFacingError ? e.message : "Session failed to start" });
        if (!(e instanceof UserFacingError)) console.error(`[${s.id}] serverless boot failed:`, e);
        await s.end("error");
        throw e;
      },
    );
    return { session: s, ready };
  }

  // ---------- boot ----------

  private async boot() {
    const ev = this.events;
    ev.emitEvent("session_started", { repo: this.ref.key, mode: "serverless" });
    store.putSession({ id: this.id, repo: this.ref.key, user: this.opts.user, startedAt: new Date().toISOString(), commands: 0, mode: "serverless" });

    let repo = store.getRepo(this.ref.key)?.serverless;
    if (!repo || repo.status !== "ready" || !repo.diskId) {
      store.putSession({ ...store.getSession(this.id)!, cold: true });
      repo = await warmupDisk(this.ref, { gallery: this.opts.gallery, onStep: (s) => ev.emitEvent("warmup_step", { ...s, mode: "serverless" }) });
    }
    this.repo = repo;
    this.repoDiskId = repo.diskId!;
    assertOwnedDiskId(this.repoDiskId);
    store.patchRepo(this.ref.key, { lastVisitAt: new Date().toISOString() });
    store.putSession({ ...store.getSession(this.id)!, installMsSaved: repo.manifest?.installOk ? repo.manifest.installMs : 0 });
    if (this.ended) return;

    void ensureTour(this.ref).then((t) => {
      if (!t || this.ended) return;
      this.tour = tourForMode(t, "serverless");
      ev.emitEvent("tour_ready", { tour: this.tour });
    });

    ev.emitEvent("disk_attached", { role: "repo", disk: repo.diskName, read_only: true, bytes: repo.manifest?.sizeBytes, files: repo.manifest?.fileCount });

    // The visitor's own disk: where their edits and shell state live between VMs.
    const t0 = performance.now();
    const scratch = await createOwnedDisk("scratch", this.ref.key, diskName("me", this.ref.key), VISITOR_UID);
    this.scratchDiskId = scratch.id;
    ev.emitEvent("disk_created", { role: "scratch", disk: scratch.name, ms: Math.round(performance.now() - t0) });
    store.putSession({ ...store.getSession(this.id)!, sandboxId: scratch.id });
    if (this.ended) {
      await this.endPromise;
      if (!store.getOwnedDisk(scratch.id)?.deletedAt) await destroyOwnedDisk(scratch.id).catch(() => {});
      return;
    }

    if (repo.tree?.length) ev.emitEvent("disk_tree", { entries: repo.tree, total_bytes: repo.tree.reduce((a, e) => a + e.bytes, 0) });

    this.promptReadyMs = Math.round(performance.now() - this.startedAt);
    ev.emitEvent("prompt_ready", { ms: this.promptReadyMs, cwd: this.cwd });
    store.putSession({ ...store.getSession(this.id)!, promptReadyMs: this.promptReadyMs });
    this.out(
      `${C.dim}Serverless shell. There is no machine here: every command you run boots a fresh Archil VM with\r\n` +
        `${this.ref.key}'s disk attached (read-only) plus your own disk (read-write), then shuts it down.${C.reset}\r\n\r\n`,
    );
    this.ready = true;
    this.prompt();
    this.resetIdle();
    this.hardTimer = setTimeout(() => void this.end("hard_cap"), config.sessionHardCapSec * 1000);
  }

  // ---------- terminal I/O ----------

  private out(s: string) {
    this.scrollback = (this.scrollback + s).slice(-SCROLLBACK_BYTES);
    for (const l of this.listeners) l(s);
  }

  onData(fn: (s: string) => void): () => void {
    if (this.scrollback) fn(this.scrollback);
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private promptText() {
    const rel = this.cwd === WORKDIR ? "" : this.cwd.startsWith(WORKDIR + "/") ? this.cwd.slice(WORKDIR.length) : ` ${this.cwd}`;
    return `${C.green}visitor@archil${C.reset}:${C.blue}${this.ref.repo}${rel}${C.reset}$ `;
  }
  private prompt() {
    this.line = "";
    this.cursor = 0;
    this.histIdx = -1;
    this.out(this.promptText());
  }
  private redraw() {
    const back = this.line.length - this.cursor;
    this.out(`\r${this.promptText()}${this.line}\x1b[K${back ? `\x1b[${back}D` : ""}`);
  }

  async write(data: string) {
    if (this.ended) return;
    this.resetIdle();
    if (this.running && !this.cmdDone) {
      await this.running.sendInput(data).catch(() => {});
      return;
    }
    if (!this.ready || this.busy) {
      this.typeahead += data;
      return;
    }
    this.edit(data);
  }

  /** Minimal readline: insert, backspace, delete, ←/→, home/end, ↑/↓ history, ^C, ^D, ^L, ^U, ^W. */
  private edit(data: string) {
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === "\x1b") {
        const m = /^\x1b(?:\[([0-9;]*)([A-Za-z~])|O([A-Za-z]))/.exec(data.slice(i));
        if (!m) continue;
        i += m[0].length - 1;
        const key = (m[2] ?? m[3]) + (m[1] ? `:${m[1]}` : "");
        if (key === "D" && this.cursor > 0) this.cursor--;
        else if (key === "C" && this.cursor < this.line.length) this.cursor++;
        else if (key === "H" || key === "~:1") this.cursor = 0;
        else if (key === "F" || key === "~:4") this.cursor = this.line.length;
        else if (key === "~:3" && this.cursor < this.line.length) this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1);
        else if (key === "A" || key === "B") {
          if (!this.history.length) continue;
          if (key === "A") this.histIdx = this.histIdx === -1 ? this.history.length - 1 : Math.max(0, this.histIdx - 1);
          else this.histIdx = this.histIdx === -1 ? -1 : this.histIdx + 1;
          if (this.histIdx >= this.history.length) this.histIdx = -1;
          this.line = this.histIdx === -1 ? "" : this.history[this.histIdx];
          this.cursor = this.line.length;
        }
        this.redraw();
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && data[i + 1] === "\n") i++;
        const rest = data.slice(i + 1);
        const line = this.line;
        this.out("\r\n");
        this.typeahead = rest + this.typeahead;
        void this.submit(line);
        return;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (this.cursor > 0) {
          this.line = this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor);
          this.cursor--;
          this.redraw();
        }
        continue;
      }
      if (ch === "\x03") {
        this.out("^C\r\n");
        this.prompt();
        continue;
      }
      if (ch === "\x04") {
        if (!this.line) {
          this.out("exit\r\n");
          void this.end("user");
          return;
        }
        continue;
      }
      if (ch === "\x0c") {
        this.out("\x1b[H\x1b[2J");
        this.redraw();
        continue;
      }
      if (ch === "\x15") {
        this.line = this.line.slice(this.cursor);
        this.cursor = 0;
        this.redraw();
        continue;
      }
      if (ch === "\x17") {
        const before = this.line.slice(0, this.cursor).replace(/\S+\s*$/, "");
        this.line = before + this.line.slice(this.cursor);
        this.cursor = before.length;
        this.redraw();
        continue;
      }
      if (ch === "\x01") {
        this.cursor = 0;
        this.redraw();
        continue;
      }
      if (ch === "\x05") {
        this.cursor = this.line.length;
        this.redraw();
        continue;
      }
      if (ch === "\t") {
        this.out("\x07"); // no completion: each keystroke would need a VM
        continue;
      }
      if (ch < " ") continue;
      this.line = this.line.slice(0, this.cursor) + ch + this.line.slice(this.cursor);
      this.cursor++;
      if (this.cursor === this.line.length) this.out(ch);
      else this.redraw();
    }
  }

  private drainTypeahead() {
    if (!this.typeahead || this.running || this.busy || this.ended) return;
    const t = this.typeahead;
    this.typeahead = "";
    this.edit(t);
  }

  private async submit(raw: string) {
    const line = raw.trim();
    if (!line) {
      this.prompt();
      this.drainTypeahead();
      return;
    }
    if (this.history.at(-1) !== line) this.history.push(line);
    if (this.history.length > 200) this.history.shift();
    if (line === "exit" || line === "logout") {
      void this.end("user");
      return;
    }
    this.busy = true;
    try {
      await this.runCommand(raw);
    } finally {
      this.busy = false;
    }
    if (this.ended) return;
    this.prompt();
    this.drainTypeahead();
  }

  // ---------- one command = one VM ----------

  private disks() {
    return { repo: { disk: this.repoDiskId!, readOnly: true }, me: this.scratchDiskId! };
  }

  private async runCommand(command: string) {
    const n = ++this.n;
    const t0 = performance.now();
    this.events.emitEvent("vm_started", { n, kind: "command" });
    const parser = new MarkerParser();
    const dec = new TextDecoder();
    let marker: PromptMarker | undefined;
    let firstByteMs: number | undefined;
    let startMs = 0;
    let lastChar = "\n";
    let exitCode: number | undefined;
    try {
      const proc = await archil().exec({
        stream: true,
        disks: this.disks(),
        command: commandScript({ command, cwd: this.cwd, n, env: this.repo?.manifest?.env, setup: this.repo?.vmSetup }),
        terminal: { cols: this.cols, rows: this.rows },
        network: egressPolicy(),
      });
      startMs = Math.round(performance.now() - t0);
      this.cmdDone = false;
      this.running = proc;
      for await (const c of proc.output) {
        firstByteMs ??= Math.round(performance.now() - t0);
        const r = parser.push(dec.decode(c.data, { stream: true }));
        if (r.text) {
          lastChar = r.text.at(-1)!;
          this.out(r.text);
        }
        for (const mk of r.markers) {
          if (mk.status === undefined) this.cmdDone = true; // early marker: stop forwarding input
          else marker = mk;
        }
      }
      const res = await proc.wait();
      exitCode = marker?.exitCode ?? res.exitCode;
    } catch (e) {
      const msg = (e as Error).message ?? "exec failed";
      this.out(`${C.red}archil.run: couldn't start a VM for that command (${msg.slice(0, 160)})${C.reset}\r\n`);
      lastChar = "\n";
      this.events.emitEvent("vm_failed", { n, message: msg.slice(0, 200) });
    } finally {
      this.running = undefined;
    }
    if (lastChar !== "\n") this.out(`${C.dim}⏎${C.reset}\r\n`);

    const totalMs = Math.round(performance.now() - t0);
    this.vms++;
    this.vmMs += totalMs;
    this.events.emitEvent("vm_finished", {
      n,
      kind: "command",
      exit_code: exitCode,
      start_ms: startMs,
      first_byte_ms: firstByteMs,
      total_ms: totalMs,
      vms: this.vms,
      vm_ms: this.vmMs,
      est_usd: +(this.vms * USD_PER_CALL).toFixed(6),
    });

    this.commands++;
    const rec = store.getSession(this.id);
    if (rec && startMs > 0 && (rec.vmStartMs?.length ?? 0) < 50) store.putSession({ ...rec, vmStartMs: [...(rec.vmStartMs ?? []), startMs] });
    if (marker) {
      this.cwd = marker.cwd || this.cwd;
      this.applyStatus(marker.status ?? "");
    }
    this.events.emitEvent("command_finished", { exit_code: exitCode ?? -1, cwd: this.cwd, duration_ms: totalMs, count: this.commands });
    this.events.emitEvent("disk_stats", { changed_files: this.changedFiles, changed: this.changedPaths, live_forks: this.otherVisitors() });
    this.checkSteps({ command, exitCode: exitCode ?? -1 });
    this.checkSteps({ changed: this.changedFiles });
  }

  private applyStatus(porcelain: string) {
    const baseline = new Set(this.repo?.baselineStatus ?? []);
    const rows = porcelain.split("\n").filter((l) => l.length > 3 && !baseline.has(l));
    this.changedPaths = rows.map((l) => ({ status: l.slice(0, 2), path: l.slice(3).replace(/^"(.*)"$/, "$1") }));
    this.changedFiles = rows.length;
  }

  private otherVisitors() {
    return liveSessions().filter((s) => s !== this && s.mode === "serverless" && s.ref.key === this.ref.key && !s.ended).length;
  }

  async resize(cols: number, rows: number) {
    this.cols = Math.max(10, Math.min(500, Math.floor(cols)));
    this.rows = Math.max(4, Math.min(200, Math.floor(rows)));
    await this.running?.resize({ cols: this.cols, rows: this.rows }).catch(() => {});
  }

  // ---------- tour ----------

  private checkSteps(e: { command?: string; exitCode?: number; changed?: number }) {
    if (!this.tour) return;
    for (const step of this.tour.steps) {
      if (this.completed.has(step.id)) continue;
      const c = step.check;
      const done =
        (c.kind === "command" && e.command !== undefined && commandMatches(c, e.command, e.exitCode ?? 0)) ||
        (c.kind === "file_changed" && (e.changed ?? 0) > 0);
      if (done) {
        this.completeStep(step.id, false);
        if (e.command !== undefined) return;
      }
    }
  }

  private completeStep(id: string, skipped: boolean) {
    const step = this.tour?.steps.find((s) => s.id === id);
    if (!step || this.completed.has(id)) return;
    this.completed.add(id);
    this.events.emitEvent("step_completed", { step: id, title: step.title, skipped, done: this.completed.size, total: this.tour!.steps.length });
  }

  skipStep(id: string) {
    if (!this.ended) this.completeStep(id, true);
  }

  // ---------- inspection (each is a VM too) ----------

  private async inspectExec(kind: string, command: string, disks: Record<string, unknown>) {
    const n = ++this.n;
    const t0 = performance.now();
    this.events.emitEvent("vm_started", { n, kind });
    const r = await archil().exec({ disks: disks as never, command });
    const totalMs = Math.round(performance.now() - t0);
    this.vms++;
    this.vmMs += totalMs;
    this.events.emitEvent("vm_finished", { n, kind, exit_code: r.exitCode, total_ms: totalMs, vms: this.vms, vm_ms: this.vmMs, est_usd: +(this.vms * USD_PER_CALL).toFixed(6) });
    return r;
  }

  async diff(path: string) {
    if (this.ended || !this.scratchDiskId) throw new UserFacingError("Session ended.");
    const entry = this.changedPaths.find((c) => c.path === path);
    if (!entry) throw new UserFacingError("That file isn't in your changed list.");
    this.resetIdle();
    const r = await this.inspectExec("diff", diffScript(entry.path, entry.status === "??"), this.disks());
    return { path: entry.path, status: entry.status, text: r.stdout, truncated: r.stdout.length >= 40000 };
  }

  async peekInstallLog() {
    if (this.ended || !this.repoDiskId) throw new UserFacingError("Session ended.");
    const r = await this.inspectExec("install_log", `tail -c 20000 ${VM_REPO}/${META_SUBDIR}/install.log 2>/dev/null || echo "(no install log)"`, {
      repo: { disk: this.repoDiskId, readOnly: true },
    });
    return r.stdout;
  }

  // ---------- lifecycle ----------

  private resetIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.end("idle"), config.sessionIdleSec * 1000);
  }

  end(reason: EndReason): Promise<void> {
    if (this.endPromise) return this.endPromise;
    this.ended = true;
    this.endReason = reason;
    clearTimeout(this.idleTimer);
    clearTimeout(this.hardTimer);
    this.endPromise = (async () => {
      await this.running?.kill().catch(() => {});
      if (this.scratchDiskId) {
        const t0 = performance.now();
        try {
          await destroyOwnedDisk(this.scratchDiskId);
          this.events.emitEvent("disk_deleted", { role: "scratch", ms: Math.round(performance.now() - t0) });
        } catch (e) {
          console.error(`[${this.id}] failed to delete scratch disk:`, (e as Error).message);
        }
      }
      const durationMs = Math.round(performance.now() - this.startedAt);
      this.events.emitEvent("session_ended", {
        reason,
        mode: "serverless",
        duration_ms: durationMs,
        commands: this.commands,
        changed_files: this.changedFiles,
        install_ms_saved: this.repo?.manifest?.installOk ? this.repo.manifest.installMs : 0,
        vms: this.vms,
        vm_ms: this.vmMs,
        est_usd: +(this.vms * USD_PER_CALL).toFixed(6),
      });
      const rec = store.getSession(this.id);
      if (rec) store.putSession({ ...rec, endedAt: new Date().toISOString(), endReason: reason, commands: this.commands, filesChanged: this.changedFiles });
      unregisterLive(this.id);
      void gcDisks().catch(() => {});
    })();
    return this.endPromise;
  }
}

/** Repo disks in use by live serverless sessions (so a re-warm doesn't delete them underneath). */
function disksInUse() {
  return new Set(liveSessions().flatMap((s) => (s.repoDiskId ? [s.repoDiskId] : [])));
}
export function gcDisks() {
  return gcRetiredDisks(disksInUse());
}

/** After a crash: delete scratch disks we created that no live session owns. Store records only; never lists. */
export async function reapOrphanedScratchDisks(): Promise<number> {
  const liveIds = new Set(liveSessions().flatMap((s) => (s instanceof ServerlessSession && s.scratchDiskId ? [s.scratchDiskId] : [])));
  let n = 0;
  for (const d of store.liveOwnedDisks()) {
    if (d.role !== "scratch" || liveIds.has(d.id)) continue;
    try {
      await destroyOwnedDisk(d.id);
      n++;
    } catch (e) {
      console.error(`reap disk ${d.name} failed:`, (e as Error).message);
    }
  }
  return n;
}
