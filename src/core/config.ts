import { kv } from "./kv";

export function num(name: string, def: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
  return n;
}
function bool(name: string, def: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return def;
  return v === "1" || v.toLowerCase() === "true";
}

/** All limits are env-configurable. */
export const config = {
  archilApiKey: process.env.ARCHIL_API_KEY ?? "",
  archilRegion: process.env.ARCHIL_REGION ?? "",
  /** Optional, server-only. Never passed into a VM. Raises GitHub API rate limits. */
  githubToken: process.env.GITHUB_TOKEN ?? "",

  repoMaxKb: num("REPO_MAX_KB", 1024 * 1024), // 1 GB (GitHub reports size in KB)
  diskMaxBytes: num("DISK_MAX_BYTES", 5 * 1024 ** 3),
  installTimeoutSec: num("INSTALL_TIMEOUT_SEC", 270),

  sessionIdleSec: num("SESSION_IDLE_SEC", 600),
  sessionHardCapSec: num("SESSION_HARD_CAP_SEC", 1800),
  sessionsPerUserPerDay: num("SESSIONS_PER_USER_PER_DAY", 10),
  /** Live sessions one user may hold at once (tabs). */
  sessionsPerUserLive: num("SESSIONS_PER_USER_LIVE", 2),
  /** Sessions hold no machine (only a small scratch disk), so the cap is about disk count and exec volume. */
  maxSessions: num("MAX_SESSIONS", 100),
  warmupsPerDay: num("WARMUPS_PER_DAY", 50),
  headCacheSec: num("HEAD_CACHE_SEC", 600),
  refreshMinIntervalSec: num("REFRESH_MIN_INTERVAL_SEC", 3600),
  /** Automatic re-setups after new commits, site-wide per day (any page view can trigger one, signed in or not). */
  refreshesPerDay: num("REFRESHES_PER_DAY", 20),

  /** Boot value of the kill switch; admins flip it at runtime (stored in KV). */
  killSwitchEnv: bool("KILL_SWITCH", false),
  /** "strict" = registries + git hosts only; "open" = unrestricted egress. */
  egress: (process.env.EGRESS_POLICY ?? "strict") as "strict" | "open",
};

/** Kill switch: disables new sessions, commands and warm-ups. Env value, overridden at runtime from /admin. */
export async function killSwitchOn(): Promise<boolean> {
  const v = await kv().get<boolean>("cfg:killswitch");
  return v ?? config.killSwitchEnv;
}
export const setKillSwitch = (on: boolean) => kv().set("cfg:killswitch", on).then(() => undefined);

export function requireArchil() {
  if (!config.archilApiKey) throw new Error("ARCHIL_API_KEY missing (put it in .env)");
  if (!config.archilRegion) throw new Error("ARCHIL_REGION missing (API keys are per region)");
}
