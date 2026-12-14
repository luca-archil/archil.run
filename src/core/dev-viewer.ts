/**
 * Who counts as signed in, and as an admin, when GitHub sign-in isn't configured.
 *
 * Without sign-in every visitor is the same "dev" stand-in: an uncapped admin. That's only safe on an isolated local
 * instance, so it's allowed only outside production AND with local-file state. An instance pointed at a state disk
 * (production's, or any shared one) fails closed instead: no viewer and no admin until sign-in is fully configured.
 * Kept free of next-auth so it can be unit-tested.
 */
import { stateBinding, stateTarget, type StateTarget } from "./state-target";

type Env = Record<string, string | undefined>;

export interface Viewer {
  /** Stable id for per-user limits and session ownership, e.g. "gh:12345". */
  id: string;
  login: string;
  dev?: boolean;
}

/** All three are needed for GitHub sign-in. */
export const authConfiguredIn = (env: Env) => !!(env.AUTH_GITHUB_ID && env.AUTH_GITHUB_SECRET && env.AUTH_SECRET);

/**
 * Whether the anonymous "dev" stand-in may be used: no sign-in, not production, and state in a local file only, both
 * in the environment now and in the process's binding that kv() uses (`bound`). If they differ (e.g. .env reloaded
 * while running), it fails closed until a restart.
 */
export const devStandInAllowed = (env: Env = process.env, bound: StateTarget = stateBinding().target) =>
  !authConfiguredIn(env) && env.NODE_ENV !== "production" && stateTarget(env) === "file" && bound === "file";

/** The viewer when sign-in isn't configured: the dev stand-in where allowed, otherwise nobody. */
export const unauthenticatedViewer = (env: Env = process.env, bound?: StateTarget): Viewer | null =>
  devStandInAllowed(env, bound) ? { id: "dev", login: "dev", dev: true } : null;

export function isAdminIn(v: Viewer | null, env: Env = process.env, bound?: StateTarget): boolean {
  if (!v) return false;
  // Re-checked here so a dev viewer can never be an admin where the stand-in isn't allowed.
  if (v.dev) return devStandInAllowed(env, bound);
  const admins = (env.ADMIN_GITHUB_LOGINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return admins.includes(v.login.toLowerCase());
}
