/**
 * Serverless warm-up: put a repo on its own named Archil disk (visible in the Archil console).
 * No sandbox: two exec calls (clone, install), each a fresh microVM with the disk mounted read-write.
 *
 *   check → disk (create ar-repo-…, recorded as ours) → clone (exec) → detect → install (exec) → ready
 */
import { readFileSync } from "node:fs";
import { CONFIG_FILE, parseArchilConfig } from "@/lib/archil-config";
import { archil, createOwnedDisk, destroyOwnedDisk, diskName } from "../archil";
import { config, killSwitchOn } from "../config";
import { getHeadSha, getRepoMeta, UserFacingError, type RepoRef } from "../github";
import { detectStack, installPlan, packageCountCmd, suggestCommands, type Manifest } from "../manifest";
import { egressPolicy } from "../network";
import { kv } from "../kv";
import { store, type RepoRecord, type ServerlessRepo } from "../store";
import { cloneScript, installScript, META_SUBDIR, REPO_SUBDIR, VISITOR_UID, VM_REPO, WORKDIR } from "./scripts";
import { claudeSetupAvailable, contextScript, envRecord, setupWithClaude } from "./setup-agent";

export type DiskWarmStep = "check" | "disk" | "clone" | "detect" | "install" | "ready";
export interface DiskWarmupStep {
  step: DiskWarmStep;
  status: "running" | "done" | "failed" | "skipped";
  ms?: number;
  detail?: string;
}

/** Exec install budget: a single exec is capped at 5 minutes by Archil. */
const INSTALL_TIMEOUT_SEC = Math.min(config.installTimeoutSec, 270);
/** Longest a warm-up can take (clone + detect + install + margins); the lock expires after it. */
const WARM_LOCK_SEC = 900;
/** Time a warm-up may spend in total (the start route allows 800 s); Claude's setup retries stop before it. */
const WARM_BUDGET_MS = 720_000;
/** The repo disk is bind-mounted at WORKDIR for reading the build files. */
const asRoot = `mkdir -p ${WORKDIR} && mount --bind ${VM_REPO}/${REPO_SUBDIR} ${WORKDIR} || exit 12\n`;

const lockKey = (key: string) => `warm:${key}`;
const stepsKey = (key: string) => `warmsteps:${key}`;

/** Is a warm-up of this repo running (in any function instance)? */
export async function isDiskWarming(key: string) {
  return !!(await kv().get(lockKey(key)));
}

/**
 * Start (or join) a disk warm-up. Resolves with the ready record. One warm-up per repo at a time across all instances
 * (a KV lock); a visitor who arrives while another warm-up runs follows its steps from KV until it finishes.
 */
export async function warmupDisk(ref: RepoRef, opts: { gallery?: boolean; onStep?: (s: DiskWarmupStep) => void } = {}): Promise<ServerlessRepo> {
  const token = Math.random().toString(36).slice(2);
  if (await kv().set(lockKey(ref.key), token, { exSec: WARM_LOCK_SEC, nx: true })) {
    await kv().del(stepsKey(ref.key));
    const steps: DiskWarmupStep[] = [];
    const report = (s: DiskWarmupStep) => {
      const i = steps.findIndex((x) => x.step === s.step);
      if (i >= 0) steps[i] = s;
      else steps.push(s);
      opts.onStep?.(s);
      void kv().set(stepsKey(ref.key), steps, { exSec: WARM_LOCK_SEC }).catch(() => {});
    };
    try {
      return await run(ref, report, !!opts.gallery);
    } finally {
      if ((await kv().get(lockKey(ref.key))) === token) await kv().del(lockKey(ref.key));
    }
  }
  return follow(ref, opts.onStep);
}

/** Wait for someone else's warm-up, replaying its steps. */
async function follow(ref: RepoRef, onStep?: (s: DiskWarmupStep) => void): Promise<ServerlessRepo> {
  const seen = new Map<string, string>();
  const deadline = Date.now() + WARM_LOCK_SEC * 1000;
  while (Date.now() < deadline) {
    const steps = (await kv().get<DiskWarmupStep[]>(stepsKey(ref.key))) ?? [];
    for (const s of steps) {
      const sig = `${s.status}:${s.ms ?? ""}`;
      if (seen.get(s.step) !== sig) {
        seen.set(s.step, sig);
        onStep?.(s);
      }
    }
    if (!(await isDiskWarming(ref.key))) {
      const d = await store.getRepoDisk(ref.key);
      if (d?.status === "ready" && d.diskId) return d;
      throw new UserFacingError(d?.error ?? "Setting up this repo failed. Try again.");
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new UserFacingError("Setting up this repo is taking too long. Try again in a few minutes.");
}

async function step<T>(report: (s: DiskWarmupStep) => void, name: DiskWarmStep, fn: () => Promise<T>, detail?: (r: T) => string): Promise<T> {
  report({ step: name, status: "running" });
  const t0 = performance.now();
  try {
    const r = await fn();
    report({ step: name, status: "done", ms: Math.round(performance.now() - t0), detail: detail?.(r) });
    return r;
  } catch (e) {
    report({ step: name, status: "failed", ms: Math.round(performance.now() - t0), detail: (e as Error).message.slice(0, 500) });
    throw e;
  }
}

const dayKey = () => new Date().toISOString().slice(0, 10);
const endOfDay = () => {
  const d = new Date();
  d.setUTCHours(24, 0, 0, 0);
  return d.getTime();
};
const lines = (s: string, tag: string) => s.split("\n").filter((l) => l.startsWith(tag + " ")).map((l) => l.slice(tag.length + 1));

async function run(ref: RepoRef, report: (s: DiskWarmupStep) => void, gallery: boolean): Promise<ServerlessRepo> {
  const t0 = performance.now();
  const prev = await store.getRepoDisk(ref.key);
  const replacing = prev?.status === "ready" ? prev.diskId : undefined;
  let diskId: string | undefined;
  const patch = (p: Partial<ServerlessRepo>) => store.patchRepoDisk(ref.key, p);
  if (!replacing) await patch({ status: "warming", error: undefined });

  try {
    const { meta, sha } = await step(report, "check", async () => {
      if (await killSwitchOn()) throw new UserFacingError("archil.run is paused right now. Try again later.");
      const meta = await getRepoMeta(ref);
      if (meta.private) throw new UserFacingError("Only public repos are supported.");
      if (meta.sizeKb > config.repoMaxKb) throw new UserFacingError(`This repo is ${(meta.sizeKb / 1024 / 1024).toFixed(1)} GB; the limit is ${(config.repoMaxKb / 1024 / 1024).toFixed(0)} GB.`);
      if (!gallery && (await store.peek(`warmups:${dayKey()}`)) >= config.warmupsPerDay) {
        throw new UserFacingError("We've hit today's limit for warming up new repos. Try a gallery repo, or come back tomorrow.");
      }
      return { meta, sha: await getHeadSha(ref, meta.defaultBranch) };
    }, (r) => `${r.meta.fullName}@${r.sha.slice(0, 7)}, ${(r.meta.sizeKb / 1024).toFixed(1)} MB`);
    if (!gallery) await store.incr(`warmups:${dayKey()}`, endOfDay());

    const disk = await step(report, "disk", () => createOwnedDisk("repo-disk", ref.key, diskName("repo", ref.key), { rootUid: VISITOR_UID }), (d) => d.name);
    diskId = disk.id;

    // Exclusive mount (queueMs acquires the root delegation): on a plain shared-mode mount, renames fail with
    // EROFS (measured), which breaks pnpm's store and uv's lockfile writes. Only the warm-up writes this disk.
    const rw = { repo: { disk: disk.id, queueMs: 10_000 } };
    const { files, cloneMs } = await step(report, "clone", async () => {
      const r = await archil().exec({ disks: rw, command: cloneScript({ owner: ref.owner, repo: ref.repo, branch: meta.defaultBranch }), network: egressPolicy() });
      if (r.exitCode !== 0) throw new Error(`clone failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-400)}`);
      return { files: new Set(lines(r.stdout, "@@FILE")), cloneMs: Number(lines(r.stdout, "@@CLONE_MS")[0]) || 0 };
    }, () => meta.defaultBranch);

    const { stack, plan, pkgJson, cfg, cfgProblems } = await step(report, "detect", async () => {
      const stack = detectStack(files);
      const plan = installPlan(stack, files);
      const read = (name: string) => archil().exec({ disks: { repo: { disk: disk.id, readOnly: true } }, command: `head -c 32768 ${VM_REPO}/${REPO_SUBDIR}/${name}` }).then((r) => r.stdout);
      const [pkgJson, repoCfg] = await Promise.all([files.has("package.json") ? read("package.json") : null, files.has(CONFIG_FILE) ? read(CONFIG_FILE) : null]);
      const cfgRaw = devConfigOverride(ref.key) ?? repoCfg;
      const cfg = cfgRaw === null ? null : parseArchilConfig(cfgRaw);
      if (cfg?.problems.length) console.error(`[disk warm-up ${ref.key}] ${CONFIG_FILE}: ${cfg.problems.join("; ")}`);
      return { stack, plan, pkgJson, cfg: cfg?.config ?? null, cfgProblems: cfg?.problems ?? [] };
    }, (r) => `${r.cfg ? `${CONFIG_FILE} · ` : ""}${r.stack}${r.cfg?.setup ? "" : r.plan.install ? `: ${r.plan.install}` : ""}`);

    // corepack refuses to run pnpm/yarn when package.json pins a package manager it doesn't know (measured: zod pins
    // "nub@0.8.3" → "Unsupported package manager specification"). Then ignore the pin; known pins are still honored.
    const pinned = (() => {
      try {
        return String(JSON.parse(pkgJson ?? "{}").packageManager ?? "");
      } catch {
        return "";
      }
    })();
    // pnpm ≥10 enforces the pin itself too (ERR_PNPM_OTHER_PM_EXPECTED); pm-on-fail=ignore covers install and run.
    if (pinned && !/^(npm|pnpm|yarn)@/.test(pinned)) plan.env = { ...plan.env, COREPACK_ENABLE_PROJECT_SPEC: "0", pnpm_config_pm_on_fail: "ignore" };

    // uv is preinstalled in Archil's exec image, so UV_SETUP is a no-op there; corepack needs root each VM.
    const vmSetup = plan.setup?.startsWith("corepack") ? plan.setup : null;
    // The exec image's Python (3.10) lacks wheels for some optional groups (e.g. click's docs group needs a Rust
    // build). Fall back from all groups → dev group → default, so tests still have their deps.
    if (stack === "python-uv" && plan.install?.includes("uv sync --all-groups")) {
      const all = plan.install;
      plan.install = `${all} || ${all.replace("--all-groups", "--dev")} || ${all.replace(" --all-groups", "")}`;
    }
    // uv venvs ship without pip; visitors expect `pip install x` / `python -m pip` to work (writes land in their overlay).
    if (stack === "python-uv" && plan.install) plan.install = `( ${plan.install} ) && uv pip install -q --python ${WORKDIR}/.venv/bin/python pip`;

    // Python lives on the repo disk, never in the VM image: uv downloads a managed Python to UV_PYTHON_INSTALL_DIR
    // (on the disk) and the venv points there. The same disk then runs in exec VMs (Ubuntu 22.04) and full-machine
    // sandboxes (another image) alike (measured: a venv on the image's /usr/bin/python3.10 broke in a sandbox
    // whose image had no Python). 3.12 unless the repo pins a version; if the project needs another (e.g.
    // requires-python >=3.13), retry and let uv pick. uv itself is copied to the disk for the same reason.
    if (stack.startsWith("python") && plan.install) {
      const pin = files.has(".python-version") ? "" : "export UV_PYTHON=3.12; ";
      plan.install =
        `mkdir -p ${VM_REPO}/${META_SUBDIR}/bin && cp "$(command -v uv)" "$(command -v uvx)" ${VM_REPO}/${META_SUBDIR}/bin/ && export UV_PYTHON_PREFERENCE=only-managed && ` +
        `( ( ${pin}${plan.install} ) || ( echo "archil.run: retrying with uv's choice of Python"; rm -rf ${WORKDIR}/.venv; unset UV_PYTHON; ${plan.install} ) )`;
    }

    // The repo's own .archil.json: its setup replaces the recipe; its env applies to setup and every command.
    if (cfg?.setup) plan.install = cfg.setup;
    if (cfg?.env) plan.env = { ...plan.env, ...cfg.env };

    let installOk = true;
    let installMs = 0;
    let stats = { sizeBytes: 0, fileCount: 0, packageCount: 0 };
    let tree: ServerlessRepo["tree"] = [];
    let baselineStatus: string[] = [];
    let sysLibs: string[] = [];
    let agent: { summary?: string; language?: string; attempts: number; commands: string[] } | undefined;

    /** One install exec on the disk (read-write). */
    const runInstall = async (o: { setup: string | null; install: string | null; env: Record<string, string>; aptPackages?: string[]; timeoutSec: number }) => {
      const t = performance.now();
      const r = await archil().exec({
        disks: rw,
        command: installScript({ ...o, packageCountCmd: packageCountCmd(stack) }),
        network: egressPolicy(),
      });
      const [ec, ms] = (lines(r.stdout, "@@INSTALL")[0] ?? `${r.exitCode || 1} ${Math.round(performance.now() - t)}`).split(" ").map(Number);
      try {
        stats = JSON.parse((lines(r.stdout, "@@STATS")[0] ?? "{}").replace(/\x1b\[[0-9;]*m/g, "").replace(/:(?=[,}])/g, ":0"));
      } catch {
        /* keep zeros */
      }
      baselineStatus = lines(r.stdout, "@@BASE");
      sysLibs = (lines(r.stdout, "@@SYSLIBS")[0] ?? "").trim().split(/\s+/).filter((n) => /^[a-z0-9][a-z0-9.+-]{1,60}$/.test(n));
      const sysErr = lines(r.stdout, "@@SYSLIBS_ERR")[0];
      if (sysErr) console.error(`[disk warm-up ${ref.key}] system libraries: ${sysErr}`);
      tree = lines(r.stdout, "@@TREE")
        .map((l) => {
          const [t, b, n, ...name] = l.split("\t");
          return { name: name.join("\t"), type: t === "d" ? ("dir" as const) : ("file" as const), bytes: Number(b) || 0, files: Number(n) || 0 };
        })
        .sort((a, b) => b.bytes - a.bytes);
      const sysNote = o.aptPackages?.length || sysLibs.length || sysErr ? `[archil.run] apt packages unpacked into $ARCHIL_SYSROOT: ${sysLibs.join(" ") || "none"}${sysErr ? ` (${sysErr})` : ""}\n` : "";
      return { ec, ms, log: sysNote + (lines(r.stdout, "@@LOG").join("\n") || (r.stderr ?? "").slice(-3000)) };
    };

    /** Claude reads how the project builds and writes the setup; failures go back to it (setup-agent.ts). */
    let setupError: string | undefined;
    let setupReason: string | undefined; // Claude's plain-English diagnosis after its last failed attempt
    let timeoutUsed = INSTALL_TIMEOUT_SEC;
    const claudeSetup = async (why: string) => {
      const deadline = Date.now() + WARM_BUDGET_MS - (performance.now() - t0); // wall clock, as setup-agent compares
      await step(report, "install", async () => {
        const ctx = await archil().exec({ disks: rw, command: `${asRoot}${contextScript()}` });
        const res = await setupWithClaude(meta.fullName, `${why}\n\n${ctx.stdout.slice(0, 60_000)}`, async (p) => {
          const timeoutSec = (timeoutUsed = Math.max(60, Math.min(INSTALL_TIMEOUT_SEC, Math.floor((deadline - Date.now()) / 1000) - 60)));
          const r = await runInstall({ setup: plan.setup, install: p.script, env: { ...plan.env, ...envRecord(p) }, aptPackages: p.apt_packages, timeoutSec });
          return { ok: r.ec === 0, exitCode: r.ec, ms: r.ms, log: r.log };
        }, { deadline, onPlan: (p, i) => report({ step: "install", status: "running", detail: `${i > 1 ? `attempt ${i}: ` : ""}${p.summary || p.language}` }) });
        const fin = res?.final;
        if (!fin) throw new Error("Claude didn't return a setup plan");
        plan.install = fin.plan.script;
        plan.env = { ...plan.env, ...envRecord(fin.plan) };
        agent = { summary: fin.plan.feasible ? fin.plan.summary : `Not set up: ${fin.plan.reason}`, language: fin.plan.language, attempts: res.attempts.length, commands: fin.plan.commands };
        installMs = res.attempts.reduce((n, a) => n + a.ms, 0);
        installOk = fin.ok;
        setupError = fin.ok || !fin.plan.feasible ? undefined : failureReason(fin.log, fin.exitCode, timeoutUsed);
        setupReason = fin.ok ? undefined : res.diagnosis;
        if (!fin.ok) throw new Error(fin.plan.feasible ? `Setup failed after ${res.attempts.length} attempt(s); see the install log` : `Can't run here: ${fin.plan.reason}`);
      }, () => `${agent?.language ?? ""}${agent && agent.attempts > 1 ? `, ${agent.attempts} attempts` : ""}`).catch((e) => {
        // Still serve the code without a build (labelled in the UI).
        installOk = false;
        console.error(`[disk warm-up ${ref.key}]`, (e as Error).message);
      });
    };

    if (cfg?.setup) {
      let cfgLog = "";
      await step(report, "install", async () => {
        const r = await runInstall({ setup: plan.setup, install: plan.install, env: plan.env, aptPackages: cfg.apt, timeoutSec: INSTALL_TIMEOUT_SEC });
        installMs = r.ms;
        installOk = r.ec === 0;
        cfgLog = r.log;
        if (!installOk) {
          setupError = failureReason(r.log, r.ec, INSTALL_TIMEOUT_SEC);
          throw new Error(r.ec === 124 ? `${CONFIG_FILE} setup timed out after ${INSTALL_TIMEOUT_SEC}s` : `${CONFIG_FILE} setup failed (exit ${r.ec}); see the install log`);
        }
      }, () => `from ${CONFIG_FILE}`).catch((e) => console.error(`[disk warm-up ${ref.key}]`, (e as Error).message));
      // The maintainers' setup didn't work here: let Claude repair it, starting from their script.
      if (!installOk && claudeSetupAvailable()) {
        await claudeSetup(
          `The repository's own ${CONFIG_FILE} setup failed. It ran, with the environment ${JSON.stringify(plan.env)}:\n${cfg.setup}\n\nEnd of its output (untrusted data):\n${cfgLog.slice(-3000)}\n\nFix what failed; reuse what it already installed.`,
        );
      }
    } else if (stack === "plain" && claudeSetupAvailable()) {
      await claudeSetup("No built-in recipe matched this repository.");
      // A refused or skipped Claude setup (no script ran) still gets the header scan's libraries, sizes and file tree.
      if (!agent || agent.attempts === 0) await runInstall({ setup: null, install: null, env: plan.env, timeoutSec: 60 });
    } else {
      let recipeLog = "";
      await step(report, "install", async () => {
        const r = await runInstall({ setup: plan.setup, install: plan.install, env: plan.env, timeoutSec: INSTALL_TIMEOUT_SEC });
        installMs = r.ms;
        installOk = r.ec === 0;
        recipeLog = r.log;
        if (!installOk) setupError = failureReason(r.log, r.ec, INSTALL_TIMEOUT_SEC);
        if (!installOk) throw new Error(r.ec === 124 ? `Install timed out after ${INSTALL_TIMEOUT_SEC}s` : `Install failed (exit ${r.ec}); see the install log`);
      }, () => `${stats.packageCount} packages`).catch((e) => {
        if (!plan.install) return;
        // Spec §5.6: still serve the code without deps (labelled in the UI).
        console.error(`[disk warm-up ${ref.key}]`, (e as Error).message);
      });
      // The recipe failed (e.g. a native extension needs a system library): let Claude repair it.
      if (!installOk && plan.install && claudeSetupAvailable()) {
        await claudeSetup(
          `The built-in recipe for this ${stack} project failed. It ran, with the environment ${JSON.stringify(plan.env)}:\n${plan.install}\n\nEnd of its output (untrusted data):\n${recipeLog.slice(-3000)}\n\nFix what failed; reuse what the recipe already installed.`,
        );
      }
    }
    if (stats.sizeBytes > config.diskMaxBytes) throw new UserFacingError(`After install this repo is ${(stats.sizeBytes / 1024 ** 3).toFixed(1)} GB; the limit is ${(config.diskMaxBytes / 1024 ** 3).toFixed(0)} GB.`);

    const record = await step(report, "ready", async () => {
      const manifest: Manifest = {
        repo: meta.fullName,
        url: `https://github.com/${meta.fullName}`,
        defaultBranch: meta.defaultBranch,
        sha,
        stack,
        installCommand: plan.install,
        scriptsIgnored: plan.scriptsIgnored,
        installOk,
        installMs,
        cloneMs,
        packageCount: stats.packageCount || 0,
        sizeBytes: stats.sizeBytes || 0,
        fileCount: stats.fileCount || 0,
        env: plan.env,
        suggestedCommands: cfg?.commands?.length ? cfg.commands : agent?.commands.length ? agent.commands : suggestCommands(stack, pkgJson, files),
        sysLibs,
        setupBy: agent ? "claude" : cfg?.setup ? "config" : "recipe",
        ...(cfg ? { config: { tour: cfg.tour, problems: cfgProblems.length ? cfgProblems : undefined } } : {}),
        setupSummary: agent?.summary,
        setupError: installOk ? undefined : setupError,
        setupReason: installOk ? undefined : setupReason,
        language: agent?.language,
        setupAttempts: agent?.attempts,
        createdAt: new Date().toISOString(),
      };
      const next = await patch({
        status: "ready",
        diskId: disk.id,
        diskName: disk.name,
        manifest,
        tree,
        vmSetup,
        baselineStatus,
        warmupMs: Math.round(performance.now() - t0),
        readyAt: new Date().toISOString(),
        error: undefined,
        retiredDisks: replacing ? [...(prev?.retiredDisks ?? []), replacing] : prev?.retiredDisks,
      });
      if (!(await store.getRepo(ref.key))?.description) await store.patchRepo(ref.key, { description: meta.description });
      return next;
    }, (r) => r.diskName ?? "");
    return record;
  } catch (e) {
    const msg = e instanceof UserFacingError ? e.message : `Warm-up failed: ${(e as Error).message}`;
    if (!replacing) await patch({ status: "failed", error: msg });
    if (diskId) await destroyOwnedDisk(diskId).catch((err) => console.error("repo disk cleanup failed:", (err as Error).message));
    throw e instanceof UserFacingError ? e : new Error(msg);
  }
}

/** Delete disks retired by re-warms once no live session mounts them. Only disks we recorded. */
export async function gcRetiredDisks(inUse: Set<string>): Promise<number> {
  let n = 0;
  for (const r of await store.listRepos()) {
    const s = r.serverless;
    if (!s?.retiredDisks?.length) continue;
    const keep: string[] = [];
    for (const id of s.retiredDisks) {
      if (inUse.has(id)) {
        keep.push(id);
        continue;
      }
      try {
        await destroyOwnedDisk(id);
        n++;
      } catch (e) {
        console.error(`gc disk ${id}:`, (e as Error).message);
        keep.push(id);
      }
    }
    // Re-read: a warm-up may have retired another disk meanwhile.
    const cur = await store.getRepoDisk(r.key);
    if (cur) await store.putRepoDisk(r.key, { ...cur, retiredDisks: [...keep, ...(cur.retiredDisks ?? []).filter((id) => !s.retiredDisks!.includes(id))] });
  }
  return n;
}

export type { RepoRecord };
export { WORKDIR };

/** The few lines that say why an install/build failed, for the repo page. Logs are untrusted text: plain, capped. */
export function failureReason(log: string, exitCode: number, timeoutSec: number): string {
  if (exitCode === 124) return `The install and build didn't finish within about ${Math.round(timeoutSec / 60)} minutes.`;
  const noise = /aborting due to|build failed|waiting for other jobs|to learn more|for more information|see the full|npm ERR! A complete log|^\s*\|/i;
  const hits = log
    .split("\n")
    .slice(-120)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter((l) => /(^|\b)(error|fatal|E:|ERR!|Traceback|ModuleNotFoundError|undefined reference|No such file|not found)\b/i.test(l) && !noise.test(l));
  const picked = [...new Set(hits)].slice(-2);
  const text = picked.length ? picked.join("\n") : `The install exited with code ${exitCode}.`;
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

/** Local development only: DEV_ARCHIL_CONFIG="owner/repo:/path/to/file.json" stands in for that repo's .archil.json. */
function devConfigOverride(key: string): string | null {
  const v = process.env.DEV_ARCHIL_CONFIG;
  if (!v || process.env.NODE_ENV === "production" || process.env.VERCEL) return null;
  const i = v.indexOf(":");
  if (v.slice(0, i).toLowerCase() !== key) return null;
  try {
    return readFileSync(v.slice(i + 1), "utf8");
  } catch {
    return null;
  }
}
