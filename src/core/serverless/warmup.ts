/**
 * Serverless warm-up: put a repo on its own named Archil disk (visible in the Archil console).
 * No sandbox: two exec calls (clone, install), each a fresh microVM with the disk mounted read-write.
 *
 *   check → disk (create ar-repo-…, recorded as ours) → clone (exec) → detect → install (exec) → ready
 */
import { archil, createOwnedDisk, destroyOwnedDisk, diskName } from "../archil.js";
import { config } from "../config.js";
import { getHeadSha, getRepoMeta, UserFacingError, type RepoRef } from "../github.js";
import { detectStack, installPlan, packageCountCmd, suggestCommands, type Manifest } from "../manifest.js";
import { egressPolicy } from "../network.js";
import { store, type RepoRecord, type ServerlessRepo } from "../store.js";
import { cloneScript, installScript, META_SUBDIR, REPO_SUBDIR, VISITOR_UID, VM_REPO, WORKDIR } from "./scripts.js";

export type DiskWarmStep = "check" | "disk" | "clone" | "detect" | "install" | "ready";
export interface DiskWarmupStep {
  step: DiskWarmStep;
  status: "running" | "done" | "failed" | "skipped";
  ms?: number;
  detail?: string;
}

/** Exec install budget: a single exec is capped at 5 minutes by Archil. */
const INSTALL_TIMEOUT_SEC = Math.min(config.installTimeoutSec, 270);

interface Warming {
  promise: Promise<ServerlessRepo>;
  steps: DiskWarmupStep[];
  listeners: Set<(s: DiskWarmupStep) => void>;
}
const inflight = new Map<string, Warming>();

export function isDiskWarming(key: string) {
  return inflight.has(key);
}

/** Start (or join) a disk warm-up. Resolves with the ready serverless record. */
export function warmupDisk(ref: RepoRef, opts: { gallery?: boolean; force?: boolean; onStep?: (s: DiskWarmupStep) => void } = {}): Promise<ServerlessRepo> {
  const existing = inflight.get(ref.key);
  if (existing) {
    if (opts.onStep) {
      for (const s of existing.steps) opts.onStep(s);
      existing.listeners.add(opts.onStep);
    }
    return existing.promise;
  }
  const w: Warming = { steps: [], listeners: new Set(), promise: undefined as unknown as Promise<ServerlessRepo> };
  if (opts.onStep) w.listeners.add(opts.onStep);
  const report = (s: DiskWarmupStep) => {
    const i = w.steps.findIndex((x) => x.step === s.step);
    if (i >= 0) w.steps[i] = s;
    else w.steps.push(s);
    for (const l of w.listeners) l(s);
  };
  w.promise = run(ref, report, !!opts.gallery).finally(() => inflight.delete(ref.key));
  inflight.set(ref.key, w);
  return w.promise;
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
  const prev = store.getRepo(ref.key)?.serverless;
  const replacing = prev?.status === "ready" ? prev.diskId : undefined;
  let diskId: string | undefined;
  const patch = (p: Partial<ServerlessRepo>) => {
    const cur = store.getRepo(ref.key)?.serverless ?? { status: "warming" as const };
    const next = { ...cur, ...p };
    store.patchRepo(ref.key, { serverless: next });
    return next;
  };
  if (!replacing) patch({ status: "warming", error: undefined });

  try {
    const { meta, sha } = await step(report, "check", async () => {
      if (config.killSwitch) throw new UserFacingError("archil.run is paused right now. Try again later.");
      const meta = await getRepoMeta(ref);
      if (meta.private) throw new UserFacingError("Only public repos are supported.");
      if (meta.sizeKb > config.repoMaxKb) throw new UserFacingError(`This repo is ${(meta.sizeKb / 1024 / 1024).toFixed(1)} GB; the limit is ${(config.repoMaxKb / 1024 / 1024).toFixed(0)} GB.`);
      if (!gallery && store.peek(`warmups:${dayKey()}`) >= config.warmupsPerDay) {
        throw new UserFacingError("We've hit today's limit for warming up new repos. Try a gallery repo, or come back tomorrow.");
      }
      return { meta, sha: await getHeadSha(ref, meta.defaultBranch) };
    }, (r) => `${r.meta.fullName}@${r.sha.slice(0, 7)}, ${(r.meta.sizeKb / 1024).toFixed(1)} MB`);
    if (!gallery) store.incr(`warmups:${dayKey()}`, endOfDay());

    const disk = await step(report, "disk", () => createOwnedDisk("repo-disk", ref.key, diskName("repo", ref.key), VISITOR_UID), (d) => d.name);
    diskId = disk.id;

    // Exclusive mount (queueMs acquires the root delegation): on a plain shared-mode mount, renames fail with
    // EROFS (measured), which breaks pnpm's store and uv's lockfile writes. Only the warm-up writes this disk.
    const rw = { repo: { disk: disk.id, queueMs: 10_000 } };
    const { files, cloneMs } = await step(report, "clone", async () => {
      const r = await archil().exec({ disks: rw, command: cloneScript({ owner: ref.owner, repo: ref.repo, branch: meta.defaultBranch }), network: egressPolicy() });
      if (r.exitCode !== 0) throw new Error(`clone failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-400)}`);
      return { files: new Set(lines(r.stdout, "@@FILE")), cloneMs: Number(lines(r.stdout, "@@CLONE_MS")[0]) || 0 };
    }, () => meta.defaultBranch);

    const { stack, plan, pkgJson } = await step(report, "detect", async () => {
      const stack = detectStack(files);
      const plan = installPlan(stack, files);
      const pkgJson = files.has("package.json")
        ? (await archil().exec({ disks: { repo: { disk: disk.id, readOnly: true } }, command: `cat ${VM_REPO}/${REPO_SUBDIR}/package.json` })).stdout
        : null;
      return { stack, plan, pkgJson };
    }, (r) => `${r.stack}${r.plan.install ? `: ${r.plan.install}` : ""}`);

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

    let installOk = true;
    let installMs = 0;
    let stats = { sizeBytes: 0, fileCount: 0, packageCount: 0 };
    let tree: ServerlessRepo["tree"] = [];
    let baselineStatus: string[] = [];
    await step(report, plan.install ? "install" : "install", async () => {
      const r = await archil().exec({
        disks: rw,
        command: installScript({ setup: plan.setup, install: plan.install, env: plan.env, packageCountCmd: packageCountCmd(stack), timeoutSec: INSTALL_TIMEOUT_SEC }),
        network: egressPolicy(),
      });
      const [ec, ms] = (lines(r.stdout, "@@INSTALL")[0] ?? "1 0").split(" ").map(Number);
      installMs = ms;
      installOk = ec === 0;
      try {
        stats = JSON.parse(lines(r.stdout, "@@STATS")[0] ?? "{}");
      } catch {
        /* keep zeros */
      }
      baselineStatus = lines(r.stdout, "@@BASE");
      tree = lines(r.stdout, "@@TREE")
        .map((l) => {
          const [t, b, n, ...name] = l.split("\t");
          return { name: name.join("\t"), type: t === "d" ? ("dir" as const) : ("file" as const), bytes: Number(b) || 0, files: Number(n) || 0 };
        })
        .sort((a, b) => b.bytes - a.bytes);
      if (!installOk) throw new Error(ec === 124 ? `Install timed out after ${INSTALL_TIMEOUT_SEC}s` : `Install failed (exit ${ec}); see the install log`);
    }, () => `${stats.packageCount} packages`).catch((e) => {
      if (!plan.install) return;
      // Spec §5.6: still serve the code without deps (labelled in the UI).
      console.error(`[disk warm-up ${ref.key}]`, (e as Error).message);
    });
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
        suggestedCommands: suggestCommands(stack, pkgJson, files),
        createdAt: new Date().toISOString(),
      };
      const next = patch({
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
      if (!store.getRepo(ref.key)?.description) store.patchRepo(ref.key, { description: meta.description });
      return next;
    }, (r) => r.diskName ?? "");
    return record;
  } catch (e) {
    const msg = e instanceof UserFacingError ? e.message : `Warm-up failed: ${(e as Error).message}`;
    if (!replacing) patch({ status: "failed", error: msg });
    if (diskId) await destroyOwnedDisk(diskId).catch((err) => console.error("repo disk cleanup failed:", (err as Error).message));
    throw e instanceof UserFacingError ? e : new Error(msg);
  }
}

/** Delete disks retired by re-warms once no live session mounts them. Only disks we recorded. */
export async function gcRetiredDisks(inUse: Set<string>): Promise<number> {
  let n = 0;
  for (const r of store.listRepos()) {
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
    store.patchRepo(r.key, { serverless: { ...s, retiredDisks: keep } });
  }
  return n;
}

export type { RepoRecord };
export { WORKDIR };
