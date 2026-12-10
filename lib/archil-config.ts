/**
 * `.archil.json`: a repo's own instructions for archil.run, committed by its maintainers. When present, setup uses it
 * instead of the built-in recipes or Claude (Claude is the fallback if its setup fails), and its tour replaces the
 * generated one. It runs with exactly the trust of the repo's code: an unprivileged throwaway VM, the egress
 * allowlist, only this repo's disk.
 *
 * {
 *   "setup": "make deps && make",              // bash, run once on the repo disk at /workspace/repo
 *   "apt": ["libncurses-dev"],                   // Ubuntu packages unpacked into $ARCHIL_SYSROOT (no root needed)
 *   "env": { "RUST_LOG": "info" },               // set for setup and for every visitor command
 *   "commands": ["make test", "./bin/app"],      // suggested commands
 *   "tour": { "summary": "…", "steps": [{ "title": "Run the tests", "command": "make test", "explain": "…" }] }
 * }
 *
 * Shared by the server (parsing) and the client (exporting a working Claude setup as a file to commit).
 */

export const CONFIG_FILE = ".archil.json";

export interface ArchilConfig {
  setup?: string;
  apt?: string[];
  env?: Record<string, string>;
  commands?: string[];
  tour?: { summary?: string; steps: ConfigStep[] };
}
export interface ConfigStep {
  title: string;
  command: string;
  explain?: string;
  /** A game or full-screen program the visitor quits themselves. */
  interactive?: boolean;
}

const APT_NAME = /^[a-z0-9][a-z0-9.+-]{1,60}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,60}$/;
const RESERVED_ENV = new Set(["HOME", "USER", "TERM", "LANG", "PATH", "ARCHIL_TOOLS", "ARCHIL_SYSROOT", "LD_PRELOAD"]);
const oneLine = (s: unknown, max: number) => (typeof s === "string" && s.trim() && !/[\r\n]/.test(s.trim()) && s.trim().length <= max ? s.trim() : undefined);
const text = (s: unknown, max: number) => (typeof s === "string" && s.trim() ? s.trim().slice(0, max) : undefined);

/** Parse leniently: invalid parts are dropped and reported, the rest is used. */
export function parseArchilConfig(raw: string): { config: ArchilConfig | null; problems: string[] } {
  const problems: string[] = [];
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw);
  } catch (e) {
    return { config: null, problems: [`${CONFIG_FILE} isn't valid JSON (${(e as Error).message})`] };
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { config: null, problems: [`${CONFIG_FILE} must be a JSON object`] };

  const c: ArchilConfig = {};
  if (j.setup !== undefined) {
    if (typeof j.setup === "string" && j.setup.trim() && j.setup.length <= 12_000) c.setup = j.setup.trim();
    else problems.push(`"setup" must be a bash script (a string up to 12,000 characters)`);
  }
  if (j.apt !== undefined) {
    const list = Array.isArray(j.apt) ? j.apt : [];
    c.apt = list.filter((n): n is string => typeof n === "string" && APT_NAME.test(n)).slice(0, 40);
    if (c.apt.length !== list.length || !Array.isArray(j.apt)) problems.push(`"apt": some package names were skipped`);
  }
  if (j.env !== undefined) {
    const env: Record<string, string> = {};
    const entries = j.env && typeof j.env === "object" && !Array.isArray(j.env) ? Object.entries(j.env as Record<string, unknown>) : [];
    for (const [k, v] of entries.slice(0, 30)) {
      const val = typeof v === "number" || typeof v === "boolean" ? String(v) : v;
      if (ENV_NAME.test(k) && !RESERVED_ENV.has(k) && typeof val === "string" && !/[\r\n]/.test(val) && val.length < 1000) env[k] = val;
      else problems.push(`"env": skipped ${k}`);
    }
    c.env = env;
  }
  if (j.commands !== undefined) {
    const list = Array.isArray(j.commands) ? j.commands : [];
    c.commands = list.map((x) => oneLine(x, 300)).filter((x): x is string => !!x).slice(0, 6);
    if (c.commands.length !== list.length) problems.push(`"commands": some entries were skipped (one line each, up to 300 characters)`);
  }
  if (j.tour !== undefined) {
    const t = j.tour as { summary?: unknown; steps?: unknown };
    const list = Array.isArray(t?.steps) ? t.steps : [];
    const steps: ConfigStep[] = [];
    for (const s of list.slice(0, 10) as Record<string, unknown>[]) {
      const title = oneLine(s?.title, 80);
      const command = oneLine(s?.command, 300);
      if (!title || !command) {
        problems.push(`"tour.steps": skipped a step without a one-line "title" and "command"`);
        continue;
      }
      steps.push({ title, command, explain: text(s.explain, 400), ...(s.interactive === true ? { interactive: true } : {}) });
    }
    if (steps.length) c.tour = { summary: text(t?.summary, 400), steps };
    else problems.push(`"tour" needs a "steps" list`);
  }
  return { config: c, problems };
}

/** A working setup as a `.archil.json` to commit (exported from a Claude or recipe setup that succeeded). */
export function toArchilConfig(m: { installCommand?: string | null; env?: Record<string, string>; sysLibs?: string[]; suggestedCommands?: string[] }, tour?: { summary?: string; steps: { title: string; command?: string; explain?: string; kind?: string; interactive?: boolean }[] }): string {
  const env = Object.fromEntries(Object.entries(m.env ?? {}).filter(([k]) => !RESERVED_ENV.has(k)));
  const steps = (tour?.steps ?? [])
    .filter((s) => s.kind !== "archil" && s.command)
    .map((s) => ({ title: s.title, command: s.command!, ...(s.explain ? { explain: s.explain } : {}), ...(s.interactive ? { interactive: true } : {}) }));
  const c: ArchilConfig = {
    ...(m.installCommand ? { setup: m.installCommand } : {}),
    ...(m.sysLibs?.length ? { apt: m.sysLibs } : {}),
    ...(Object.keys(env).length ? { env } : {}),
    ...(m.suggestedCommands?.length ? { commands: m.suggestedCommands } : {}),
    ...(steps.length ? { tour: { ...(tour?.summary ? { summary: tour.summary } : {}), steps } } : {}),
  };
  return JSON.stringify(c, null, 2) + "\n";
}
