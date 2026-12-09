import "server-only";

/** Server-side client for the orchestrator. ORCHESTRATOR_SECRET never reaches the browser. */
const base = () => process.env.ORCHESTRATOR_URL ?? "http://localhost:8787";

export type RepoStatus = "cold" | "warming" | "ready" | "failed";

export interface Manifest {
  repo: string;
  url: string;
  defaultBranch: string;
  sha: string;
  stack: string;
  installCommand: string | null;
  scriptsIgnored: boolean;
  installOk: boolean;
  installMs: number;
  cloneMs: number;
  packageCount: number;
  sizeBytes: number;
  fileCount: number;
  suggestedCommands: string[];
  createdAt: string;
}

export type StepCheck = { kind: "prompt" } | { kind: "command"; match: string[]; success: boolean } | { kind: "file_changed" };

export interface TourStep {
  id: string;
  title: string;
  explain: string;
  command?: string;
  check: StepCheck;
  reveal?: string;
  kind: "archil" | "repo";
}

export interface Tour {
  summary: string;
  source: "claude" | "heuristic";
  steps: TourStep[];
  generatedAt: string;
}

export interface RepoView {
  key: string;
  /** The repo disk's status (both modes run on it). */
  status: RepoStatus;
  /** A newer commit exists than the one on the disk. */
  behind: boolean;
  /** A new disk for the newer commit is being set up in the background. */
  refreshing: boolean;
  tour?: Tour;
  /** The same tour, told for serverless mode. */
  tourServerless?: Tour;
  description?: string | null;
  serverless: {
    status: RepoStatus;
    diskName?: string;
    manifest?: Manifest;
    warmupMs?: number;
    readyAt?: string;
    error?: string;
  };
}

export type Mode = "serverless" | "machine";

export interface GalleryItem extends RepoView {
  repo: string;
  stack: string;
  test: string;
  approved: boolean;
  /** Not in the curated list: someone opened it recently and its disk is ready. */
  recent?: boolean;
}

export interface Stats {
  warmups: number;
  sessions: number;
  installMsSaved: number;
  medianWarmPromptMs: number | null;
  medianColdPromptMs: number | null;
  liveSessions: number;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(base() + path, { cache: "no-store" });
  if (!res.ok) throw new Error(`orchestrator ${path}: ${res.status}`);
  return res.json();
}

export const getRepo = (owner: string, repo: string) =>
  get<RepoView>(`/api/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
export const getGallery = () => get<GalleryItem[]>("/api/gallery");
export const getStats = () => get<Stats>("/api/stats");

export interface ModeStats {
  sessions: number;
  warmSamples: number;
  medianWarmPromptMs: number | null;
  medianWarmupMs: number | null;
  warmupSamples: number;
  commands: number;
}
export interface Compare {
  serverless: ModeStats & { medianVmStartMs: number | null; vmStartSamples: number };
  machine: ModeStats;
  pricing: { usdPerExec: number; usdPerSandboxHour: number; vcpu: number; memMiB: number };
  maxConcurrentSandboxes: number;
  sessionCapSec: number;
}
export const getCompare = () => get<Compare>("/api/compare");

export async function internal(path: string, init: { method?: string; body?: unknown } = {}) {
  const res = await fetch(base() + path, {
    method: init.method ?? "GET",
    headers: { "content-type": "application/json", "x-orchestrator-secret": process.env.ORCHESTRATOR_SECRET ?? "" },
    body: init.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

export const publicWsBase = () => (process.env.ORCHESTRATOR_PUBLIC_URL ?? base()).replace(/^http/, "ws");
