/** Read-only views for the web app's pages. No secrets and no disk IDs in public views. */
import gallery from "../../data/gallery.json";
import { config, killSwitchOn } from "./config";
import type { RepoRef } from "./github";
import { kvBackend } from "./kv";
import { store, type RepoRecord } from "./store";
import { isDiskWarming } from "./serverless/warmup";
import { USD_PER_CALL } from "./serverless/session";
import { tourForMode } from "./tour";

export interface GalleryEntry {
  repo: string;
  stack: string;
  test: string;
  approved: boolean;
}

export function loadGallery(): GalleryEntry[] {
  return (gallery as { repos: GalleryEntry[] }).repos;
}

function publicRepo(r: RepoRecord | undefined, key: string, warming: boolean) {
  const status = warming && r?.serverless?.status !== "ready" ? "warming" : (r?.serverless?.status ?? "cold");
  return {
    key,
    status,
    // A newer commit exists than the one on the disk; a refresh sets up a new disk in the background.
    behind: !!(r?.head && r.serverless?.manifest?.sha && r.head.sha !== r.serverless.manifest.sha),
    refreshing: warming && r?.serverless?.status === "ready",
    tour: r?.tour ? tourForMode(r.tour, "serverless") : undefined,
    description: r?.description ?? null,
    serverless: {
      status,
      diskName: r?.serverless?.diskName,
      manifest: r?.serverless?.manifest,
      warmupMs: r?.serverless?.warmupMs,
      readyAt: r?.serverless?.readyAt,
      error: r?.serverless?.status === "failed" ? r.serverless.error : undefined,
    },
  };
}

export async function repoView(ref: RepoRef) {
  return publicRepo(await store.getRepo(ref.key), ref.key, await isDiskWarming(ref.key));
}


/** Curated repos first, then repos whose disk is ready (most recently set up first). */
export async function galleryView() {
  const curated = loadGallery();
  const all = await store.listRepos();
  const byKey = new Map(all.map((r) => [r.key, r]));
  return curated.map((g) => ({ ...g, ...publicRepo(byKey.get(g.repo.toLowerCase()), g.repo.toLowerCase(), false) }));
}

/** The repos this person has opened, most recent first. Only ever shown to that person. */
export async function yourReposView(user: string, limit = 12) {
  const all = await store.userRepos(user);
  const recs = await Promise.all(all.slice(0, limit * 2).map(([key]) => store.getRepo(key)));
  // A repo with no record left (removed) isn't shown.
  const opened = all.slice(0, limit * 2).map((o, i) => [o, recs[i]] as const).filter(([, r]) => r).slice(0, limit);
  return opened.map(([[key, lastOpenedAt], r]) => {
    const m = r?.serverless?.manifest;
    const status = r?.serverless?.status ?? "cold";
    return {
      repo: m?.repo || key,
      lastOpenedAt,
      // ready: opens straight to a terminal; unbuilt: the code is there but setup failed; failed/cold: needs setting up again
      state: status === "ready" ? (m && !m.installOk ? "unbuilt" : "ready") : status === "warming" ? "warming" : status === "failed" ? "failed" : "cold",
      language: m?.language?.split(/[\s(,/]/)[0] || ({ node: "Node", python: "Python" } as Record<string, string>)[m?.stack?.split("-")[0] ?? ""] || "",
    };
  });
}

/** Live serverless numbers for /compare, from real sessions in the store. */
export async function compareView() {
  const sessions = (await store.listSessions()).filter((s) => (s.mode ?? (s.sandboxId?.startsWith("dsk-") ? "serverless" : "other")) === "serverless");
  const warm = sessions.filter((s) => !s.cold && s.promptReadyMs != null).map((s) => s.promptReadyMs!);
  const warmups = (await store.listRepos()).filter((r) => r.serverless?.status === "ready" && r.serverless.warmupMs).map((r) => r.serverless!.warmupMs!);
  const vmStarts = sessions.flatMap((s) => s.vmStartMs ?? []);
  return {
    sessions: sessions.length,
    commands: sessions.reduce((a, s) => a + (s.commands ?? 0), 0),
    warmSamples: warm.length,
    medianWarmPromptMs: median(warm),
    warmupSamples: warmups.length,
    medianWarmupMs: median(warmups),
    vmStartSamples: vmStarts.length,
    medianVmStartMs: median(vmStarts),
    usdPerExec: USD_PER_CALL,
    sessionCapSec: config.sessionHardCapSec,
  };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

export async function statsView() {
  const sessions = await store.listSessions();
  const warm = sessions.filter((s) => !s.cold && s.promptReadyMs != null).map((s) => s.promptReadyMs!);
  const cold = sessions.filter((s) => s.cold && s.promptReadyMs != null).map((s) => s.promptReadyMs!);
  const repos = (await store.listRepos()).filter((r) => r.serverless?.status === "ready");
  return {
    warmups: repos.length,
    sessions: sessions.length,
    installMsSaved: sessions.reduce((a, s) => a + (s.cold ? 0 : (s.installMsSaved ?? 0)), 0),
    medianWarmPromptMs: median(warm),
    medianColdPromptMs: median(cold),
    liveSessions: (await store.liveIds()).length,
  };
}

export async function adminView() {
  const today = new Date().toISOString().slice(0, 10);
  const sessions = (await store.listSessions()).filter((s) => s.startedAt.startsWith(today));
  const live = await store.listLive();
  const disks = await store.liveOwnedDisks();
  const repos = await store.listRepos();
  const commandsToday = sessions.reduce((a, s) => a + (s.commands ?? 0), 0);
  return {
    killSwitch: await killSwitchOn(),
    egress: config.egress,
    store: kvBackend(),
    limits: {
      maxSessions: config.maxSessions,
      sessionsPerUserPerDay: config.sessionsPerUserPerDay,
      warmupsPerDay: config.warmupsPerDay,
      idleSec: config.sessionIdleSec,
      hardCapSec: config.sessionHardCapSec,
    },
    today: {
      sessions: sessions.length,
      commands: commandsToday,
      warmups: await store.peek(`warmups:${today}`),
      // Commands are the bulk of the VMs; diffs and log peeks add a few.
      estExecUsd: +(commandsToday * USD_PER_CALL).toFixed(4),
    },
    live: live.map((s) => ({ id: s.id, repo: s.repo, user: s.user, ageSec: Math.round((Date.now() - s.startedAt) / 1000), commands: s.commands, disk: s.scratchDiskName })),
    ownedLiveDisks: disks.map((d) => ({ name: d.name, role: d.role, repo: d.repo, createdAt: d.createdAt })),
    repos: repos.map((r) => ({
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
