/**
 * State store. Production should use a shared store (e.g. Upstash Redis); this file-backed store implements the
 * same small interface for local dev and the CLI. Single orchestrator process only.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";
import type { Manifest } from "./manifest.js";
import type { Tour } from "./tour.js";

export type RepoStatus = "warming" | "ready" | "failed";

export interface RepoRecord {
  key: string; // "owner/repo", lowercased
  lastVisitAt?: string;
  lastRefreshAt?: string;
  /** Cached HEAD of the default branch (refresh check). */
  head?: { sha: string; at: number };
  description?: string | null;
  /** Guided steps for this repo (regenerated when the manifest changes). */
  tour?: Tour;
  /** The repo's named Archil disk. Both modes run on it: serverless (a VM per command) and full machine (a sandbox). */
  serverless?: ServerlessRepo;
}

/** Fields from the retired golden/fork design, stripped from stored records at startup. */
const LEGACY_REPO_FIELDS = ["status", "goldenSandboxId", "goldenName", "checkpoint", "sha", "manifest", "error", "warmupStartedAt", "readyAt", "refreshing", "retiredGoldens"];

export interface ServerlessRepo {
  status: "warming" | "ready" | "failed";
  diskId?: string;
  diskName?: string;
  manifest?: Manifest;
  /** Top-level entries on the repo disk (for the disk panel's file map). */
  tree?: { name: string; type: "dir" | "file"; bytes: number; files: number }[];
  /** Root-only per-VM setup (e.g. corepack enable); VMs are fresh every command. */
  vmSetup?: string | null;
  /** `git status --porcelain` lines right after warm-up (installer artifacts), hidden from visitors' change lists. */
  baselineStatus?: string[];
  warmupMs?: number;
  readyAt?: string;
  error?: string;
  /** Previous disks replaced by a re-warm; deleted once no live session mounts them. */
  retiredDisks?: string[];
}

/** "golden" and "refresh" only appear on records from the retired fork design (all deleted). */
export type OwnedRole = "golden" | "session" | "refresh";
export interface OwnedSandbox {
  id: string;
  name: string;
  role: OwnedRole;
  repo: string;
  /** Legacy (fork design): the golden a fork came from. */
  parentId?: string;
  createdAt: string;
  deletedAt?: string;
}

export type OwnedDiskRole = "repo-disk" | "scratch" | "probe";
/** An Archil disk archil.run created. Same rule as sandboxes: only disks recorded here may be deleted. */
export interface OwnedDisk {
  id: string;
  name: string;
  role: OwnedDiskRole;
  repo: string;
  createdAt: string;
  deletedAt?: string;
}

export interface SessionRecord {
  id: string;
  repo: string;
  user?: string;
  sandboxId?: string;
  startedAt: string;
  /** True if this session had to wait for a warm-up. */
  cold?: boolean;
  promptReadyMs?: number;
  /** Install time this session skipped (ms), from the manifest. */
  installMsSaved?: number;
  endedAt?: string;
  endReason?: string;
  commands: number;
  filesChanged?: number;
  /** Absent on records from before modes were tracked; sessions with a sandboxId were machine mode. */
  mode?: "serverless" | "machine";
  /** Serverless only: time from exec call to VM started, per command (first 50). */
  vmStartMs?: number[];
}

interface State {
  repos: Record<string, RepoRecord>;
  owned: Record<string, OwnedSandbox>;
  ownedDisks?: Record<string, OwnedDisk>;
  sessions: Record<string, SessionRecord>;
  counters: Record<string, { n: number; exp: number }>;
  /** Small settings we compute once (e.g. the sandbox image's digest reference). */
  kv?: Record<string, string>;
}

class FileStore {
  private path: string;
  private _state: State = { repos: {}, owned: {}, sessions: {}, counters: {} };
  private mtimeMs = -1;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true });
    this.path = join(dir, "state.json");
  }

  /** Reload if another process (CLI, scripts) wrote the file since we last read/wrote it. */
  private get state(): State {
    try {
      const m = statSync(this.path).mtimeMs;
      if (m !== this.mtimeMs) {
        this._state = JSON.parse(readFileSync(this.path, "utf8"));
        this.mtimeMs = m;
      }
    } catch {
      /* no file yet */
    }
    return this._state;
  }

  private flush() {
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(this._state, null, 2));
    renameSync(tmp, this.path);
    this.mtimeMs = statSync(this.path).mtimeMs;
  }

  getRepo(key: string): RepoRecord | undefined {
    return this.state.repos[key];
  }
  putRepo(r: RepoRecord) {
    this.state.repos[r.key] = r;
    this.flush();
  }
  patchRepo(key: string, patch: Partial<RepoRecord>): RepoRecord {
    const r = { ...(this.state.repos[key] ?? { key }), ...patch };
    this.state.repos[key] = r;
    this.flush();
    return r;
  }
  /** Drop golden/fork-era fields from stored repo records. Returns how many records changed. */
  stripLegacyRepoFields(): number {
    let n = 0;
    for (const r of Object.values(this.state.repos) as unknown as Record<string, unknown>[]) {
      const had = LEGACY_REPO_FIELDS.filter((f) => f in r);
      for (const f of had) delete r[f];
      if (had.length) n++;
    }
    if (n) this.flush();
    return n;
  }
  listRepos(): RepoRecord[] {
    return Object.values(this.state.repos);
  }

  addOwned(o: OwnedSandbox) {
    this.state.owned[o.id] = o;
    this.flush();
  }
  getOwned(id: string): OwnedSandbox | undefined {
    return this.state.owned[id];
  }
  markDeleted(id: string) {
    const o = this.state.owned[id];
    if (o) {
      o.deletedAt = new Date().toISOString();
      this.flush();
    }
  }
  liveOwned(): OwnedSandbox[] {
    return Object.values(this.state.owned).filter((o) => !o.deletedAt);
  }

  addOwnedDisk(d: OwnedDisk) {
    (this.state.ownedDisks ??= {})[d.id] = d;
    this.flush();
  }
  getOwnedDisk(id: string): OwnedDisk | undefined {
    return this.state.ownedDisks?.[id];
  }
  markDiskDeleted(id: string) {
    const d = this.state.ownedDisks?.[id];
    if (d) {
      d.deletedAt = new Date().toISOString();
      this.flush();
    }
  }
  liveOwnedDisks(): OwnedDisk[] {
    return Object.values(this.state.ownedDisks ?? {}).filter((d) => !d.deletedAt);
  }

  putSession(s: SessionRecord) {
    this.state.sessions[s.id] = s;
    this.flush();
  }
  getSession(id: string) {
    return this.state.sessions[id];
  }
  listSessions(): SessionRecord[] {
    return Object.values(this.state.sessions);
  }

  /** Increment a counter that expires at `exp` (ms epoch). Returns the new value. */
  incr(key: string, exp: number): number {
    const now = Date.now();
    const c = this.state.counters[key];
    const n = c && c.exp > now ? c.n + 1 : 1;
    this.state.counters[key] = { n, exp };
    this.flush();
    return n;
  }
  peek(key: string): number {
    const c = this.state.counters[key];
    return c && c.exp > Date.now() ? c.n : 0;
  }
  kvGet(key: string): string | undefined {
    return this.state.kv?.[key];
  }
  kvSet(key: string, value: string) {
    (this.state.kv ??= {})[key] = value;
    this.flush();
  }
}

export const store = new FileStore(config.dataDir);
export type Store = FileStore;
