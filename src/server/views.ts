/** Read-only JSON views for the web app. No secrets, no sandbox IDs in public views. */
import { readFileSync } from "node:fs";
import { config } from "../core/config.js";
import type { RepoRef } from "../core/github.js";
import { liveSessions } from "../core/session.js";
import { store, type RepoRecord } from "../core/store.js";
import { isDiskWarming } from "../core/serverless/warmup.js";
import { tourForMode } from "../core/tour.js";

export interface GalleryEntry {
  repo: string;
  stack: string;
  test: string;
  approved: boolean;
}

export function loadGallery(): GalleryEntry[] {
  try {
    return JSON.parse(readFileSync("data/gallery.json", "utf8")).repos;
  } catch {
    return [];
  }
}

function publicRepo(r: RepoRecord | undefined, key: string) {
  // One disk serves both modes, so the repo's status is its disk's status.
  const status = isDiskWarming(key) && r?.serverless?.status !== "ready" ? "warming" : (r?.serverless?.status ?? "cold");
  return {
    key,
    status,
    // A newer commit exists than the one on the disk; a refresh sets up a new disk in the background.
    behind: !!(r?.head && r.serverless?.manifest?.sha && r.head.sha !== r.serverless.manifest.sha),
    refreshing: isDiskWarming(key) && r?.serverless?.status === "ready",
    tour: r?.tour,
    tourServerless: r?.tour ? tourForMode(r.tour, "serverless") : undefined,
    description: r?.description ?? null,
    serverless: {
      status: isDiskWarming(key) && r?.serverless?.status !== "ready" ? "warming" : (r?.serverless?.status ?? "cold"),
      diskName: r?.serverless?.diskName,
      manifest: r?.serverless?.manifest,
      warmupMs: r?.serverless?.warmupMs,
      readyAt: r?.serverless?.readyAt,
      error: r?.serverless?.status === "failed" ? r.serverless.error : undefined,
    },
  };
}

export function repoView(ref: RepoRef) {
  return publicRepo(store.getRepo(ref.key), ref.key);
}

const RECENT_LIMIT = 9;

/** Curated repos first, then repos whose serverless disk is ready (most recently set up first). */
export function galleryView() {
  const curated = loadGallery();
  const seen = new Set(curated.map((g) => g.repo.toLowerCase()));
  const recent = store
    .listRepos()
    .filter((r) => r.serverless?.status === "ready" && r.serverless.manifest && !seen.has(r.key))
    .sort((a, b) => (b.serverless!.readyAt ?? "").localeCompare(a.serverless!.readyAt ?? ""))
    .slice(0, RECENT_LIMIT)
    .map((r): GalleryEntry & { recent: true } => {
      const m = r.serverless!.manifest!;
      return { repo: m.repo || r.key, stack: m.stack.split("-")[0], test: m.suggestedCommands[0] ?? "ls -la", approved: false, recent: true };
    });
  return [...curated, ...recent].map((g) => ({ ...g, ...publicRepo(store.getRepo(g.repo.toLowerCase()), g.repo.toLowerCase()) }));
}

/** Live per-mode numbers for /compare, from real sessions and warm-ups in the store. */
export function compareView() {
  const sessions = store.listSessions();
  // Older records: serverless sessions stored their scratch disk ID (dsk-…) in sandboxId; machine sessions a sandbox ID.
  // Full machine moved onto the named disk on 2026-12-09; older machine sessions (checkpoint forks, no `mode` field)
  // measured a different design, so they're excluded.
  const modeOf = (s: (typeof sessions)[number]) => s.mode ?? (s.sandboxId && !s.sandboxId.startsWith("dsk-") ? "legacy-fork" : "serverless");
  const repos = store.listRepos();
  const per = (mode: "serverless" | "machine") => {
    const ss = sessions.filter((s) => modeOf(s) === mode);
    const warm = ss.filter((s) => !s.cold && s.promptReadyMs != null).map((s) => s.promptReadyMs!);
    // One warm-up (the repo's Archil disk) serves both modes.
    const warmups = repos.filter((r) => r.serverless?.status === "ready" && r.serverless.warmupMs).map((r) => r.serverless!.warmupMs!);
    return {
      sessions: ss.length,
      warmSamples: warm.length,
      medianWarmPromptMs: median(warm),
      medianWarmupMs: median(warmups),
      warmupSamples: warmups.length,
      commands: ss.reduce((a, s) => a + (s.commands ?? 0), 0),
    };
  };
  const vmStarts = sessions.flatMap((s) => s.vmStartMs ?? []);
  return {
    serverless: { ...per("serverless"), medianVmStartMs: median(vmStarts), vmStartSamples: vmStarts.length },
    machine: per("machine"),
    pricing: {
      usdPerExec: 0.05 / 1000,
      usdPerSandboxHour: +(config.vcpu * 0.055 + (config.memMiB / 1024) * 0.02).toFixed(4),
      vcpu: config.vcpu,
      memMiB: config.memMiB,
    },
    maxConcurrentSandboxes: config.maxConcurrentSessions,
    sessionCapSec: config.sessionHardCapSec,
  };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export function statsView() {
  const sessions = store.listSessions();
  const warm = sessions.filter((s) => !s.cold && s.promptReadyMs != null).map((s) => s.promptReadyMs!);
  const cold = sessions.filter((s) => s.cold && s.promptReadyMs != null).map((s) => s.promptReadyMs!);
  const repos = store.listRepos().filter((r) => r.serverless?.status === "ready");
  return {
    warmups: repos.length,
    sessions: sessions.length,
    installMsSaved: sessions.reduce((a, s) => a + (s.cold ? 0 : (s.installMsSaved ?? 0)), 0),
    medianWarmPromptMs: median(warm),
    medianColdPromptMs: median(cold),
    liveSessions: liveSessions().length,
  };
}

export function adminView() {
  const today = new Date().toISOString().slice(0, 10);
  const sessions = store.listSessions().filter((s) => s.startedAt.startsWith(today));
  const minutes = sessions.reduce((a, s) => {
    const end = s.endedAt ? Date.parse(s.endedAt) : Date.now();
    return a + (end - Date.parse(s.startedAt)) / 60_000;
  }, 0);
  const hourly = config.vcpu * 0.055 + (config.memMiB / 1024) * 0.02; // Developer/Team rates
  return {
    killSwitch: config.killSwitch,
    egress: config.egress,
    limits: {
      maxConcurrentSessions: config.maxConcurrentSessions,
      sessionsPerUserPerDay: config.sessionsPerUserPerDay,
      warmupsPerDay: config.warmupsPerDay,
      idleSec: config.sessionIdleSec,
      hardCapSec: config.sessionHardCapSec,
    },
    today: {
      sessions: sessions.length,
      warmups: store.peek(`warmups:${today}`),
      sandboxMinutes: Math.round(minutes),
      estComputeUsd: +((minutes / 60) * hourly).toFixed(2),
    },
    live: liveSessions().map((s) => ({
      id: s.id,
      repo: s.ref.key,
      mode: s.mode,
      sandbox: s.sandbox?.name,
      ageSec: Math.round((performance.now() - s.startedAt) / 1000),
      commands: s.commands,
    })),
    ownedLiveSandboxes: store.liveOwned().map((o) => ({ name: o.name, role: o.role, repo: o.repo, createdAt: o.createdAt })),
    ownedLiveDisks: store.liveOwnedDisks().map((d) => ({ name: d.name, role: d.role, repo: d.repo, createdAt: d.createdAt })),
    repos: store.listRepos().map((r) => ({
      key: r.key,
      status: r.serverless?.status ?? "cold",
      disk: r.serverless?.diskName,
      sizeBytes: r.serverless?.manifest?.sizeBytes ?? 0,
      estStorageUsdMonth: +(((r.serverless?.manifest?.sizeBytes ?? 0) / 1024 ** 3) * 0.2).toFixed(3),
      lastVisitAt: r.lastVisitAt,
      retiredDisks: r.serverless?.retiredDisks?.length ?? 0,
    })),
  };
}
