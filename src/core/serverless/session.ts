/**
 * Serverless sessions, as stateless functions over the KV store, so each step can run in any Vercel function.
 *
 * A session is a record (live:<id>) plus the visitor's own Archil disk. Each command is ONE streamed exec (a fresh microVM):
 *   /mnt/archil/repo  the repo's Archil disk, read-only, shared by every visitor
 *   /mnt/archil/me    the visitor's own Archil disk, read-write (created for this session, deleted at the end)
 * See scripts.ts for how edits, cwd and env persist between VMs.
 *
 * The browser runs the line editor. While a command runs, its keystrokes (REPL input, answers, Ctrl-C) are queued in
 * the state store (in:<id>) by /input and forwarded by the function streaming that command, which checks the queue every 250 ms.
 * Streamed execs can't be reattached from another request (the SDK has no attach for exec), hence the queue.
 *
 * Command text stays in memory (step checks); it's never logged or put in an event.
 */
import { randomBytes } from "node:crypto";
import type { SandboxProcess } from "disk";
import { archil, assertOwnedDiskId, createOwnedDisk, destroyOwnedDisk, diskName } from "../archil";
import { config, killSwitchOn } from "../config";
import { makeEvent, type SessionEvent, type SessionEventType } from "../events";
import { UserFacingError, type RepoRef } from "../github";
import { kv } from "../kv";
import { MarkerParser, type PromptMarker } from "../markers";
import { egressPolicy } from "../network";
import { store, type LiveState, type SessionRecord } from "../store";
import { commandMatches, tourForMode, type Tour } from "../tour";
import { commandScript, diffScript, META_SUBDIR, SERVERLESS_TIMEOUT_SEC, VISITOR_UID, VM_REPO, WORKDIR } from "./scripts";
import { gcRetiredDisks, warmupDisk } from "./warmup";

/** Archil list price per serverless call at the default size (docs: $0.05 per 1,000). */
export const USD_PER_CALL = 0.05 / 1000;
/** How often a running command checks for queued keystrokes. */
const INPUT_POLL_MS = 250;
/** A run holds this lock; it outlives the longest command plus saving state. */
const RUN_LOCK_SEC = SERVERLESS_TIMEOUT_SEC + 45;

export type EndReason = "user" | "idle" | "hard_cap" | "disconnect" | "error" | "shutdown";

export interface Sink {
  ev(e: SessionEvent): void;
  /** Terminal bytes. */
  out?(s: string): void;
  /** Ask Claude: the assistant's text and the commands it runs (assistant.ts). */
  bot?(l: import("./assistant").AskLine): void;
}

const C = { reset: "\x1b[0m", dim: "\x1b[2m", red: "\x1b[31m" };
const newSessionId = () => `s_${randomBytes(9).toString("base64url")}`;
const activeKey = (id: string) => `act:${id}`;
const inputKey = (id: string) => `in:${id}`;
const runKey = (id: string) => `run:${id}`;
const endedKey = (id: string) => `ended:${id}`;

export class SessionGoneError extends UserFacingError {
  constructor(readonly ended?: SessionEvent) {
    super("This session has ended.");
  }
}

/** Load a live session that belongs to `user`. Throws SessionGoneError (with the summary) once it has ended. */
export async function loadSession(id: string, user: string): Promise<LiveState> {
  const st = await store.getLive(id);
  if (!st) throw new SessionGoneError((await kv().get<SessionEvent>(endedKey(id))) ?? undefined);
  if (st.user !== user) throw new UserFacingError("Not your session.");
  return st;
}

const touch = (id: string) => kv().set(activeKey(id), Date.now(), { exSec: 6 * 3600 });

// ---------- start ----------

/**
 * Start a session: set the repo up on its disk if needed (streaming warm-up steps), create the visitor's own disk,
 * then report prompt_ready. On failure the session is cleaned up and an `error` event is sent.
 */
export async function startSession(ref: RepoRef, opts: { user: string; gallery?: boolean }, sink: Sink): Promise<LiveState | undefined> {
  const id = newSessionId();
  const t0 = performance.now();
  const emit = (type: SessionEventType, f: Record<string, unknown> = {}) => sink.ev(makeEvent(id, type, f));
  emit("session_started", { repo: ref.key, mode: "serverless" });
  // The stats record is built here and written once, after the prompt (off the critical path).
  const rec: SessionRecord = { id, repo: ref.key, user: opts.user, startedAt: new Date().toISOString(), commands: 0, mode: "serverless" };

  let st: LiveState | undefined;
  try {
    let repo = await store.getRepoDisk(ref.key);
    if (!repo || repo.status !== "ready" || !repo.diskId) {
      rec.cold = true;
      repo = await warmupDisk(ref, { gallery: opts.gallery, onStep: (s) => emit("warmup_step", { ...s, mode: "serverless" }) });
    }
    await assertOwnedDiskId(repo.diskId!);
    const installMsSaved = repo.manifest?.installOk ? repo.manifest.installMs : 0;
    rec.installMsSaved = installMsSaved;
    emit("disk_attached", { role: "repo", disk: repo.diskName, read_only: true, bytes: repo.manifest?.sizeBytes, files: repo.manifest?.fileCount });

    // Record the session BEFORE creating its disk, so the sweep always knows whose disk it is.
    st = {
      id,
      repo: ref.key,
      owner: ref.owner,
      name: ref.repo,
      user: opts.user,
      startedAt: Date.now(),
      lastActiveAt: Date.now(),
      cwd: WORKDIR,
      n: 0,
      commands: 0,
      vms: 0,
      vmMs: 0,
      changed: [],
      completed: [],
      repoDiskId: repo.diskId!,
      repoDiskName: repo.diskName,
      installMsSaved,
    };
    await Promise.all([store.putLive(st, true), touch(id)]);

    const t1 = performance.now();
    const scratch = await createOwnedDisk("scratch", ref.key, diskName("me", ref.key), { rootUid: VISITOR_UID, session: id });
    st = { ...st, scratchDiskId: scratch.id, scratchDiskName: scratch.name };
    await store.putLive(st);
    rec.sandboxId = scratch.id;
    emit("disk_created", { role: "scratch", disk: scratch.name, ms: Math.round(performance.now() - t1) });

    if (repo.tree?.length) emit("disk_tree", { entries: repo.tree, total_bytes: repo.tree.reduce((a, e) => a + e.bytes, 0) });
    rec.promptReadyMs = Math.round(performance.now() - t0);
    emit("prompt_ready", { ms: rec.promptReadyMs, cwd: WORKDIR, session: id });
    await Promise.all([store.addSession(rec), store.patchRepo(ref.key, { lastVisitAt: new Date().toISOString() })]);
    return st;
  } catch (e) {
    emit("error", { message: e instanceof UserFacingError ? e.message : "Session failed to start" });
    if (!(e instanceof UserFacingError)) console.error(`[${id}] start failed:`, e);
    await store.addSession({ ...rec, endedAt: new Date().toISOString(), endReason: "error" }).catch(() => {});
    if (st) await endSession(id, "error").catch(() => {});
    return undefined;
  }
}

// ---------- one command = one VM ----------

const disksFor = (st: LiveState) => ({ repo: { disk: st.repoDiskId, readOnly: true }, me: st.scratchDiskId! });

async function tourFor(repoKey: string): Promise<Tour | undefined> {
  const r = await store.getRepo(repoKey);
  return r?.tour ? tourForMode(r.tour, "serverless") : undefined;
}

/** Steps a finished command (or the changed-file count) completes. */
function stepsDone(tour: Tour | undefined, done: Set<string>, e: { command?: string; exitCode?: number; changed?: number }): { id: string; title: string }[] {
  if (!tour) return [];
  const out: { id: string; title: string }[] = [];
  for (const step of tour.steps) {
    if (done.has(step.id)) continue;
    const c = step.check;
    const ok = (c.kind === "command" && e.command !== undefined && commandMatches(c, e.command, e.exitCode ?? 0)) || (c.kind === "file_changed" && (e.changed ?? 0) > 0);
    if (ok) {
      out.push({ id: step.id, title: step.title });
      done.add(step.id);
      if (e.command !== undefined) break; // one command completes one step
    }
  }
  return out;
}

/** Run one command in a fresh VM, streaming its output to `sink`. Keystrokes queued by /input are forwarded meanwhile. */
export async function runCommand(id: string, user: string, command: string, size: { cols: number; rows: number }, sink: Sink, signal?: AbortSignal): Promise<void> {
  let st = await loadSession(id, user);
  const [paused, repo] = await Promise.all([killSwitchOn(), store.getRepoDisk(st.repo)]);
  if (paused) throw new UserFacingError("archil.run is paused right now.");
  if (!st.scratchDiskId) throw new UserFacingError("Your disk isn't ready yet.");
  if (!(await kv().set(runKey(id), 1, { exSec: RUN_LOCK_SEC, nx: true }))) throw new UserFacingError("A command is already running in this session.");
  const emit = (type: SessionEventType, f: Record<string, unknown> = {}) => sink.ev(makeEvent(id, type, f));
  const out = (s: string) => sink.out?.(s);
  try {
    await Promise.all([touch(id), kv().ldel(inputKey(id))]);
    const n = st.n + 1;
    const cols = Math.max(10, Math.min(500, Math.floor(size.cols) || 120));
    const rows = Math.max(4, Math.min(200, Math.floor(size.rows) || 32));
    const t0 = performance.now();
    emit("vm_started", { n, kind: "command" });
    const parser = new MarkerParser();
    const dec = new TextDecoder();
    let marker: PromptMarker | undefined;
    let firstByteMs: number | undefined;
    let startMs = 0;
    let lastChar = "\n";
    let exitCode: number | undefined;
    let proc: SandboxProcess | undefined;
    let cmdDone = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    const onAbort = () => void proc?.kill().catch(() => {});
    signal?.addEventListener("abort", onAbort);
    try {
      proc = await archil().exec({
        stream: true,
        disks: disksFor(st),
        command: commandScript({ command, cwd: st.cwd, n, env: repo?.manifest?.env, setup: repo?.vmSetup }),
        terminal: { cols, rows },
        network: egressPolicy(),
      });
      startMs = Math.round(performance.now() - t0);
      if (signal?.aborted) onAbort();
      let polling = false;
      poll = setInterval(async () => {
        if (polling || cmdDone) return;
        polling = true;
        try {
          const items = await kv().lpopAll<{ d?: string; c?: number; r?: number; kill?: boolean }>(inputKey(id), 200);
          for (const it of items) {
            if (it.kill) await proc!.kill().catch(() => {});
            else if (typeof it.d === "string" && !cmdDone) await proc!.sendInput(it.d).catch(() => {});
            else if (it.c && it.r) await proc!.resize({ cols: Math.max(10, Math.min(500, it.c)), rows: Math.max(4, Math.min(200, it.r)) }).catch(() => {});
          }
        } catch {
          /* next tick */
        } finally {
          polling = false;
        }
      }, INPUT_POLL_MS);
      for await (const c of proc.output) {
        firstByteMs ??= Math.round(performance.now() - t0);
        const r = parser.push(dec.decode(c.data, { stream: true }));
        if (r.text) {
          lastChar = r.text.at(-1)!;
          out(r.text);
        }
        for (const mk of r.markers) {
          if (mk.status === undefined) cmdDone = true; // early marker: the command exited, the VM is saving state
          else marker = mk;
        }
      }
      const res = await proc.wait();
      exitCode = marker?.exitCode ?? res.exitCode;
    } catch (e) {
      const msg = (e as Error).message ?? "exec failed";
      out(`${C.red}archil.run: couldn't start a VM for that command (${msg.slice(0, 160)})${C.reset}\r\n`);
      lastChar = "\n";
      emit("vm_failed", { n, message: msg.slice(0, 200) });
    } finally {
      clearInterval(poll);
      signal?.removeEventListener("abort", onAbort);
    }
    if (lastChar !== "\n") out(`${C.dim}⏎${C.reset}\r\n`);

    const totalMs = Math.round(performance.now() - t0);
    // Re-read: a diff or skip may have updated the record meanwhile.
    const [fresh, tour, rec, others] = await Promise.all([store.getLive(id), tourFor(st.repo), store.getSession(id), otherVisitors(st)]);
    st = fresh ?? st;
    const baseline = new Set(repo?.baselineStatus ?? []);
    const changed = marker
      ? (marker.status ?? "")
          .split("\n")
          .filter((l) => l.length > 3 && !baseline.has(l))
          .map((l) => ({ status: l.slice(0, 2), path: l.slice(3).replace(/^"(.*)"$/, "$1") }))
      : st.changed;
    const done = new Set(st.completed);
    // "Change a file" completes on a command that changed files and isn't itself a tour step (a build step's output
    // shouldn't tick it off before the visitor has edited anything).
    const byCommand = stepsDone(tour, done, { command, exitCode: exitCode ?? -1 });
    const before = new Map(st.changed.map((c) => [c.path, c.status]));
    const newlyChanged = changed.filter((c) => before.get(c.path) !== c.status).length;
    const steps = [...byCommand, ...(byCommand.length ? [] : stepsDone(tour, done, { changed: newlyChanged }))];
    st = {
      ...st,
      n: Math.max(st.n, n),
      cwd: marker?.cwd || st.cwd,
      commands: st.commands + 1,
      vms: st.vms + 1,
      vmMs: st.vmMs + totalMs,
      changed,
      completed: [...done],
      lastActiveAt: Date.now(),
    };
    await Promise.all([
      store.putLive(st),
      touch(id),
      rec ? store.putSession({ ...rec, commands: st.commands, filesChanged: changed.length, vmStartMs: startMs > 0 && (rec.vmStartMs?.length ?? 0) < 50 ? [...(rec.vmStartMs ?? []), startMs] : rec.vmStartMs }) : null,
    ]);

    emit("vm_finished", { n, kind: "command", exit_code: exitCode, start_ms: startMs, first_byte_ms: firstByteMs, total_ms: totalMs, vms: st.vms, vm_ms: st.vmMs, est_usd: +(st.vms * USD_PER_CALL).toFixed(6) });
    emit("command_finished", { exit_code: exitCode ?? -1, cwd: st.cwd, duration_ms: totalMs, count: st.commands });
    emit("disk_stats", { changed_files: changed.length, changed, live_forks: others });
    for (const s of steps) emit("step_completed", { step: s.id, title: s.title, skipped: false, done: done.size, total: tour!.steps.length });
  } finally {
    await kv().del(runKey(id));
  }
}

async function otherVisitors(st: LiveState) {
  return (await store.listLive()).filter((s) => s.id !== st.id && s.repo === st.repo).length;
}

/** Queue terminal input (or a resize) for the command running in this session. */
export async function queueInput(id: string, user: string, item: { d?: string; c?: number; r?: number }) {
  await loadSession(id, user);
  await Promise.all([kv().rpush(inputKey(id), item), touch(id)]);
}

// ---------- tour ----------

export async function skipStep(id: string, user: string, stepId: string): Promise<SessionEvent | null> {
  const st = await loadSession(id, user);
  const tour = await tourFor(st.repo);
  const step = tour?.steps.find((s) => s.id === stepId);
  if (!step || st.completed.includes(stepId)) return null;
  const completed = [...st.completed, stepId];
  await store.putLive({ ...st, completed });
  return makeEvent(id, "step_completed", { step: stepId, title: step.title, skipped: true, done: completed.length, total: tour!.steps.length });
}

// ---------- inspection (each is a VM too) ----------

async function inspectExec(st: LiveState, kind: string, command: string, disks: Record<string, unknown>) {
  const n = st.n + 1;
  const events: SessionEvent[] = [makeEvent(st.id, "vm_started", { n, kind })];
  const t0 = performance.now();
  const r = await archil().exec({ disks: disks as never, command });
  const totalMs = Math.round(performance.now() - t0);
  const cur = (await store.getLive(st.id)) ?? st;
  const next = { ...cur, n: Math.max(cur.n, n), vms: cur.vms + 1, vmMs: cur.vmMs + totalMs };
  await store.putLive(next);
  events.push(makeEvent(st.id, "vm_finished", { n, kind, exit_code: r.exitCode, total_ms: totalMs, vms: next.vms, vm_ms: next.vmMs, est_usd: +(next.vms * USD_PER_CALL).toFixed(6) }));
  return { r, events };
}

export async function diff(id: string, user: string, path: string) {
  const st = await loadSession(id, user);
  if (!st.scratchDiskId) throw new UserFacingError("Your disk isn't ready yet.");
  const entry = st.changed.find((c) => c.path === path);
  if (!entry) throw new UserFacingError("That file isn't in your changed list.");
  await touch(id);
  const { r, events } = await inspectExec(st, "diff", diffScript(entry.path, entry.status === "??"), disksFor(st));
  return { path: entry.path, status: entry.status, text: r.stdout, truncated: r.stdout.length >= 40000, events };
}

export async function installLog(id: string, user: string) {
  const st = await loadSession(id, user);
  await touch(id);
  const { r, events } = await inspectExec(st, "install_log", `tail -c 20000 ${VM_REPO}/${META_SUBDIR}/install.log 2>/dev/null || echo "(no install log)"`, {
    repo: { disk: st.repoDiskId, readOnly: true },
  });
  return { text: r.stdout, events };
}

// ---------- end ----------

/**
 * End a session: stop its running command, delete the visitor's disk (ownership-checked), record the summary.
 * Idempotent; returns the session_ended event (also kept for an hour so a late request can show it).
 */
export async function endSession(id: string, reason: EndReason): Promise<SessionEvent[]> {
  const st = await store.getLive(id);
  if (!st) {
    const ended = await kv().get<SessionEvent>(endedKey(id));
    return ended ? [ended] : [];
  }
  if (!(await kv().set(`ending:${id}`, 1, { exSec: 120, nx: true }))) return [];
  const events: SessionEvent[] = [];
  try {
    // Stop a running command (its function forwards the kill), then wait briefly for it to let go of the disk.
    if (await kv().get(runKey(id))) {
      await kv().rpush(inputKey(id), { kill: true });
      for (let i = 0; i < 20 && (await kv().get(runKey(id))); i++) await new Promise((r) => setTimeout(r, 250));
    }
    if (st.scratchDiskId) {
      const t0 = performance.now();
      try {
        await destroyOwnedDisk(st.scratchDiskId);
        events.push(makeEvent(id, "disk_deleted", { role: "scratch", ms: Math.round(performance.now() - t0) }));
      } catch (e) {
        // The sweep retries: the disk is recorded as ours with this session, which is no longer live.
        console.error(`[${id}] failed to delete scratch disk:`, (e as Error).message);
      }
    }
    const durationMs = Date.now() - st.startedAt;
    const ended = makeEvent(id, "session_ended", {
      reason,
      mode: "serverless",
      duration_ms: durationMs,
      commands: st.commands,
      changed_files: st.changed.length,
      install_ms_saved: st.installMsSaved,
      vms: st.vms,
      vm_ms: st.vmMs,
      est_usd: +(st.vms * USD_PER_CALL).toFixed(6),
    });
    events.push(ended);
    await kv().set(endedKey(id), ended, { exSec: 3600 });
    await store.patchSession(id, { endedAt: new Date().toISOString(), endReason: reason, commands: st.commands, filesChanged: st.changed.length });
    await store.dropLive(id);
    await kv().del(activeKey(id));
    return events;
  } finally {
    await kv().del(`ending:${id}`);
  }
}

// ---------- sweep (cron, and opportunistically after requests) ----------

/**
 * Housekeeping, safe to run anywhere at any time:
 *  - end sessions idle for SESSION_IDLE_SEC or older than SESSION_HARD_CAP_SEC,
 *  - delete scratch disks we recorded whose session is no longer live (crashed functions, failed deletes),
 *  - delete repo disks retired by refreshes once no live session mounts them.
 * Works only from our own records (never lists Archil resources); every delete goes through destroyOwnedDisk.
 */
export async function sweep(): Promise<{ ended: number; scratchDeleted: number; retiredDeleted: number }> {
  const now = Date.now();
  let ended = 0;
  const live = await store.listLive();
  for (const st of live) {
    const act = (await kv().get<number>(activeKey(st.id))) ?? st.lastActiveAt;
    const reason: EndReason | null = now - st.startedAt > config.sessionHardCapSec * 1000 ? "hard_cap" : now - act > config.sessionIdleSec * 1000 ? "idle" : null;
    if (!reason) continue;
    if (reason === "idle" && (await kv().get(runKey(st.id)))) continue; // a running command counts as activity
    const evs = await endSession(st.id, reason).catch((e) => (console.error(`sweep end ${st.id}:`, (e as Error).message), []));
    if (evs.length) ended++;
  }
  const liveIds = new Set(await store.liveIds());
  let scratchDeleted = 0;
  for (const d of await store.liveOwnedDisks()) {
    if (d.role !== "scratch") continue;
    const ageMs = now - Date.parse(d.createdAt);
    // Give a just-created disk time for its session record to land.
    if ((d.session && liveIds.has(d.session)) || ageMs < 5 * 60_000) continue;
    try {
      await destroyOwnedDisk(d.id);
      scratchDeleted++;
    } catch (e) {
      console.error(`sweep scratch ${d.name}:`, (e as Error).message);
    }
  }
  const inUse = new Set((await store.listLive()).map((s) => s.repoDiskId));
  const retiredDeleted = await gcRetiredDisks(inUse);
  return { ended, scratchDeleted, retiredDeleted };
}

/** Run the sweep at most once a minute (for dev, where there is no cron; harmless in production). */
export async function maybeSweep() {
  if (await kv().set("sweep:recent", 1, { exSec: 60, nx: true })) await sweep().catch((e) => console.error("sweep:", (e as Error).message));
}
