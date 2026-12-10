/**
 * archil.run's records, on the KV store (an Archil disk of our own in production, a local file in dev). See kv.ts.
 *
 * Keys:
 *   repo:<key>   RepoMeta (description, cached HEAD, visit times)     repos      set of repo keys
 *   rdisk:<key>  ServerlessRepo (the repo's Archil disk + manifest)
 *   tour:<key>   Tour
 *   disk:<id>    OwnedDisk: every Archil disk we created              disks:live set of not-yet-deleted disk IDs
 *   sess:<id>    SessionRecord (stats)                                sess:recent list of recent session IDs
 *   live:<id>    LiveState (a session in progress)                    live       set of live session IDs
 *   ctr:<name>   counters with expiry
 * Separate keys per writer, so a warm-up, a tour build and a visit never overwrite each other's fields.
 */
import { kv } from "./kv";
import type { Manifest } from "./manifest";
import type { Tour } from "./tour";

export interface RepoRecord {
  key: string; // "owner/repo", lowercased
  lastVisitAt?: string;
  lastRefreshAt?: string;
  /** Cached HEAD of the default branch (refresh check). */
  head?: { sha: string; at: number };
  description?: string | null;
  /** Guided steps for this repo (regenerated when the manifest changes). */
  tour?: Tour;
  /** The repo's named Archil disk. */
  serverless?: ServerlessRepo;
}
type RepoMeta = Omit<RepoRecord, "tour" | "serverless">;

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

export type OwnedDiskRole = "repo-disk" | "scratch" | "probe" | "state";
/** An Archil disk archil.run created. Only disks recorded here may ever be deleted. */
export interface OwnedDisk {
  id: string;
  name: string;
  role: OwnedDiskRole;
  repo: string;
  /** Scratch disks: the session that owns it. */
  session?: string;
  createdAt: string;
  deletedAt?: string;
}

export interface SessionRecord {
  id: string;
  repo: string;
  user?: string;
  /** Legacy records: serverless sessions stored their scratch disk ID here, machine sessions a sandbox ID. */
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
  /** Absent on old records; "machine" sessions are from the retired full-machine mode. */
  mode?: "serverless" | "machine";
  /** Time from exec call to VM started, per command (first 50). */
  vmStartMs?: number[];
}

/** A serverless session in progress. Every request on the session reads and writes this. */
export interface LiveState {
  id: string;
  repo: string; // repo key
  owner: string;
  name: string;
  user: string;
  startedAt: number;
  lastActiveAt: number;
  cwd: string;
  /** VM counter (commands, diffs, log peeks). */
  n: number;
  commands: number;
  vms: number;
  vmMs: number;
  changed: { status: string; path: string }[];
  completed: string[];
  repoDiskId: string;
  repoDiskName?: string;
  scratchDiskId?: string;
  scratchDiskName?: string;
  installMsSaved: number;
}

const RECENT_SESSIONS = 2000;
const USER_REPOS = 50;

export const store = {
  // ---------- repos ----------
  async getRepo(key: string): Promise<RepoRecord | undefined> {
    const [meta, disk, tour] = await kv().mget<unknown>([`repo:${key}`, `rdisk:${key}`, `tour:${key}`]);
    if (!meta && !disk && !tour) return undefined;
    return { ...((meta as RepoMeta) ?? { key }), key, serverless: (disk as ServerlessRepo) ?? undefined, tour: (tour as Tour) ?? undefined };
  },
  async listRepos(): Promise<RepoRecord[]> {
    const keys = await kv().smembers("repos");
    const out: RepoRecord[] = [];
    for (let i = 0; i < keys.length; i += 50) {
      const chunk = keys.slice(i, i + 50);
      const vals = await kv().mget<unknown>(chunk.flatMap((k) => [`repo:${k}`, `rdisk:${k}`, `tour:${k}`]));
      chunk.forEach((k, j) => {
        const [meta, disk, tour] = vals.slice(j * 3, j * 3 + 3);
        out.push({ ...((meta as RepoMeta) ?? { key: k }), key: k, serverless: (disk as ServerlessRepo) ?? undefined, tour: (tour as Tour) ?? undefined });
      });
    }
    return out;
  },
  /** Patch the repo's own fields (not its disk or tour). */
  async patchRepo(key: string, patch: Partial<RepoMeta>): Promise<void> {
    const cur = (await kv().get<RepoMeta>(`repo:${key}`)) ?? { key };
    await Promise.all([kv().set(`repo:${key}`, { ...cur, ...patch, key }), kv().sadd("repos", key)]);
  },
  getRepoDisk: (key: string) => kv().get<ServerlessRepo>(`rdisk:${key}`).then((v) => v ?? undefined),
  async putRepoDisk(key: string, d: ServerlessRepo): Promise<void> {
    await Promise.all([kv().set(`rdisk:${key}`, d), kv().sadd("repos", key)]);
  },
  async patchRepoDisk(key: string, patch: Partial<ServerlessRepo>): Promise<ServerlessRepo> {
    const next = { ...((await store.getRepoDisk(key)) ?? { status: "warming" as const }), ...patch };
    await store.putRepoDisk(key, next);
    return next;
  },
  putTour: (key: string, t: Tour) => kv().set(`tour:${key}`, t).then(() => undefined),

  // ---------- owned disks (the ownership records) ----------
  async addOwnedDisk(d: OwnedDisk): Promise<void> {
    await Promise.all([kv().set(`disk:${d.id}`, d), kv().sadd("disks:live", d.id)]);
  },
  getOwnedDisk: (id: string) => kv().get<OwnedDisk>(`disk:${id}`).then((v) => v ?? undefined),
  async markDiskDeleted(id: string): Promise<void> {
    const d = await store.getOwnedDisk(id);
    await Promise.all([d ? kv().set(`disk:${id}`, { ...d, deletedAt: new Date().toISOString() }) : null, kv().srem("disks:live", id)]);
  },
  async liveOwnedDisks(): Promise<OwnedDisk[]> {
    const ids = await kv().smembers("disks:live");
    return (await kv().mget<OwnedDisk>(ids.map((i) => `disk:${i}`))).filter((d): d is OwnedDisk => !!d && !d.deletedAt);
  },

  // ---------- sessions (stats) ----------
  /** Record a new session (once). */
  async addSession(s: SessionRecord): Promise<void> {
    await Promise.all([
      kv().set(`sess:${s.id}`, s),
      kv().rpush("sess:recent", s.id, Math.random() < 0.05 ? RECENT_SESSIONS : undefined),
      s.user ? store.touchUserRepo(s.user, s.repo, s.startedAt) : null,
    ]);
  },

  // ---------- each person's own repos (private to them: "Your repos" on the home page) ----------
  /** Remember that this user opened this repo (most recent first, at most USER_REPOS). */
  async touchUserRepo(user: string, repo: string, at = new Date().toISOString()): Promise<void> {
    const cur = (await kv().get<Record<string, string>>(`urepos:${user}`)) ?? {};
    cur[repo] = cur[repo] && cur[repo] > at ? cur[repo] : at;
    const keep = Object.entries(cur).sort((a, b) => b[1].localeCompare(a[1])).slice(0, USER_REPOS);
    await kv().set(`urepos:${user}`, Object.fromEntries(keep));
  },
  /** [repo, last opened] pairs, most recent first. */
  async userRepos(user: string): Promise<[string, string][]> {
    const cur = (await kv().get<Record<string, string>>(`urepos:${user}`)) ?? {};
    return Object.entries(cur).sort((a, b) => b[1].localeCompare(a[1]));
  },
  putSession: (s: SessionRecord) => kv().set(`sess:${s.id}`, s).then(() => undefined),
  getSession: (id: string) => kv().get<SessionRecord>(`sess:${id}`).then((v) => v ?? undefined),
  async patchSession(id: string, patch: Partial<SessionRecord>): Promise<void> {
    const cur = await store.getSession(id);
    if (cur) await kv().set(`sess:${id}`, { ...cur, ...patch });
  },
  async listSessions(): Promise<SessionRecord[]> {
    const ids = await kv().lrange<string>("sess:recent", 0, -1);
    const out: SessionRecord[] = [];
    for (let i = 0; i < ids.length; i += 100) out.push(...(await kv().mget<SessionRecord>(ids.slice(i, i + 100).map((x) => `sess:${x}`))).filter((s): s is SessionRecord => !!s));
    return out;
  },

  // ---------- live sessions ----------
  async putLive(s: LiveState, isNew = false): Promise<void> {
    await Promise.all([kv().set(`live:${s.id}`, s, { exSec: 6 * 3600 }), isNew ? kv().sadd("live", s.id) : null]);
  },
  getLive: (id: string) => kv().get<LiveState>(`live:${id}`).then((v) => v ?? undefined),
  async dropLive(id: string): Promise<void> {
    await Promise.all([kv().del(`live:${id}`), kv().srem("live", id)]);
  },
  liveIds: () => kv().smembers("live"),
  async listLive(): Promise<LiveState[]> {
    const ids = await kv().smembers("live");
    const vals = await kv().mget<LiveState>(ids.map((i) => `live:${i}`));
    // A live:<id> key that expired leaves its ID in the set; drop it.
    for (let i = 0; i < ids.length; i++) if (!vals[i]) await kv().srem("live", ids[i]);
    return vals.filter((v): v is LiveState => !!v);
  },

  // ---------- counters, settings ----------
  /** Increment a counter that expires at `expMs` (epoch ms). Returns the new value. */
  incr: (key: string, expMs: number) => kv().incr(`ctr:${key}`, Math.max(1, Math.ceil((expMs - Date.now()) / 1000))),
  peek: (key: string) => kv().count(`ctr:${key}`),
};
