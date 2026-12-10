/** Shapes the server hands to the browser (pages and API routes). Types only. */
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
  /** Set when Claude set the repo up, e.g. "Rust (cargo)". */
  language?: string;
  setupBy?: "recipe" | "claude" | "config";
  /** From the repo's .archil.json: its tour, and anything in the file that was skipped. */
  config?: { tour?: import("@/lib/archil-config").ArchilConfig["tour"]; problems?: string[] };
  /** Claude's setup: what it built, or "Not set up: <reason>" when it judged the repo can't work here. */
  setupSummary?: string;
  /** Why the install/build failed: the key error lines from its log (or a timeout). Absent when it succeeded. */
  setupError?: string;
  /** Claude's one- or two-sentence explanation of why the build failed, for visitors. */
  setupReason?: string;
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
  source: "claude" | "heuristic" | "config";
  steps: TourStep[];
  generatedAt: string;
}

export interface RepoView {
  key: string;
  /** The repo disk's status. */
  status: RepoStatus;
  /** A newer commit exists than the one on the disk. */
  behind: boolean;
  /** A new disk for the newer commit is being set up in the background. */
  refreshing: boolean;
  tour?: Tour;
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

/** A repo the signed-in person has opened ("Your repos"). */
export interface YourRepo {
  repo: string;
  lastOpenedAt: string;
  state: "ready" | "unbuilt" | "warming" | "failed" | "cold";
  language: string;
}

export interface GalleryItem extends RepoView {
  repo: string;
  stack: string;
  test: string;
  approved: boolean;
}

export interface Stats {
  warmups: number;
  sessions: number;
  installMsSaved: number;
  medianWarmPromptMs: number | null;
  medianColdPromptMs: number | null;
  liveSessions: number;
}

export interface Compare {
  sessions: number;
  commands: number;
  warmSamples: number;
  medianWarmPromptMs: number | null;
  warmupSamples: number;
  medianWarmupMs: number | null;
  vmStartSamples: number;
  medianVmStartMs: number | null;
  usdPerExec: number;
  sessionCapSec: number;
}
