/**
 * Where archil.run's state lives. kv() picks its backend with this, and auth uses the same answer to decide whether the
 * anonymous dev stand-in is allowed, so the two can't disagree.
 *   disk     an Archil state disk (ARCHIL_STATE_DISK_ID): production's, or any shared one
 *   file     a local JSON file under DATA_DIR: an isolated local dev instance
 *   invalid  no usable target (on Vercel without a state disk): kv() refuses to start
 */
export type StateTarget = "disk" | "file" | "invalid";

type Env = Record<string, string | undefined>;

export function stateTarget(env: Env = process.env): StateTarget {
  if (env.ARCHIL_STATE_DISK_ID) return "disk";
  if (env.VERCEL) return "invalid";
  return "file";
}
