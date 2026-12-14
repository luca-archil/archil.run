/**
 * Where archil.run's state lives. kv() picks its backend from stateBinding(), and auth checks the same binding before
 * allowing the anonymous dev stand-in, so the two can't disagree.
 *   disk     an Archil state disk (ARCHIL_STATE_DISK_ID): production's, or any shared one
 *   file     a local JSON file under DATA_DIR: an isolated local dev instance
 *   invalid  no usable target (on Vercel without a state disk): kv() refuses to start
 *
 * The binding is decided once per process (kept on globalThis, like kv()'s cache). `next dev` reloads .env into
 * process.env while running; a reload never moves state or auth to another target. Changing it needs a restart.
 */
export type StateTarget = "disk" | "file" | "invalid";
export interface StateBinding {
  target: StateTarget;
  /** The state disk's ID when target is "disk", else "". */
  diskId: string;
}

type Env = Record<string, string | undefined>;

export function stateBindingFor(env: Env): StateBinding {
  if (env.ARCHIL_STATE_DISK_ID) return { target: "disk", diskId: env.ARCHIL_STATE_DISK_ID };
  return { target: env.VERCEL ? "invalid" : "file", diskId: "" };
}

/** What the environment says now. Auth also requires this to agree with the process's binding. */
export const stateTarget = (env: Env = process.env): StateTarget => stateBindingFor(env).target;

const g = globalThis as unknown as { __archilRunState?: StateBinding };

/** This process's binding: fixed at first use. */
export const stateBinding = (): StateBinding => (g.__archilRunState ??= stateBindingFor(process.env));

/** For tests only: forget the binding (the next stateBinding() reads process.env again). */
export const resetStateBindingForTests = () => void delete g.__archilRunState;
