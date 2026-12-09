import "dotenv/config";

function num(name: string, def: number): number {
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

/** All limits are env-configurable (SPEC §7). */
export const config = {
  archilApiKey: process.env.ARCHIL_API_KEY ?? "",
  archilRegion: process.env.ARCHIL_REGION ?? "",
  /** Optional, orchestrator-only. Never passed into a sandbox. Raises GitHub API rate limits. */
  githubToken: process.env.GITHUB_TOKEN ?? "",

  baseImage: process.env.SANDBOX_IMAGE ?? "node:24-bookworm",
  vcpu: num("SANDBOX_VCPU", 2),
  memMiB: num("SANDBOX_MEM_MIB", 4096),

  repoMaxKb: num("REPO_MAX_KB", 1024 * 1024), // 1 GB (GitHub reports size in KB)
  diskMaxBytes: num("DISK_MAX_BYTES", 5 * 1024 ** 3),
  installTimeoutSec: num("INSTALL_TIMEOUT_SEC", 600),
  warmupTtlSec: num("WARMUP_TTL_SEC", 1800),

  sessionIdleSec: num("SESSION_IDLE_SEC", 600),
  sessionHardCapSec: num("SESSION_HARD_CAP_SEC", 1800),
  sessionsPerUserPerDay: num("SESSIONS_PER_USER_PER_DAY", 5),
  maxConcurrentSessions: num("MAX_CONCURRENT_SESSIONS", 15),
  /** Serverless sessions hold no sandbox (only a scratch disk), so the cap is much higher. */
  maxServerlessSessions: num("MAX_SERVERLESS_SESSIONS", 100),
  warmupsPerDay: num("WARMUPS_PER_DAY", 50),
  headCacheSec: num("HEAD_CACHE_SEC", 600),
  refreshMinIntervalSec: num("REFRESH_MIN_INTERVAL_SEC", 3600),

  /** Kill switch: disables new sessions and warm-ups instantly. */
  killSwitch: bool("KILL_SWITCH", false),
  /** "strict" = registries + git hosts only; "open" = unrestricted egress. */
  egress: (process.env.EGRESS_POLICY ?? "strict") as "strict" | "open",

  dataDir: process.env.DATA_DIR ?? ".data",
  port: num("PORT", 8787),
};

export function requireArchil() {
  if (!config.archilApiKey) throw new Error("ARCHIL_API_KEY missing (put it in .env)");
  if (!config.archilRegion) throw new Error("ARCHIL_REGION missing (API keys are per region)");
}
