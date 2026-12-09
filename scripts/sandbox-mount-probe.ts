/**
 * Probe for "full machine on the named disk": can visitor sandboxes mount a repo's Archil disk read-only, several at once,
 * with the same overlay-on-tmpfs layer serverless uses? Measures boot time.
 *
 * Safety: creates two sandboxes of our own (ar-probe-…, recorded via createOwnedSandbox, onTimeout "delete" + 10 min TTL as a
 * server-side backstop), mounts an existing repo disk of OURS read-only (assertOwnedDiskId), deletes only those two sandboxes.
 * No listing, nothing else touched.
 *
 * Usage: npx tsx --env-file=.env scripts/sandbox-mount-probe.ts mkaz/termgraph [image]
 */
import { archil, assertOwnedDiskId, createOwnedSandbox, destroyOwned, sandboxName } from "../src/core/archil.js";
import { egressPolicy } from "../src/core/network.js";
import { store } from "../src/core/store.js";
import { VM_REPO, REPO_SUBDIR, WORKDIR } from "../src/core/serverless/scripts.js";

const repo = (process.argv[2] ?? "mkaz/termgraph").toLowerCase();
const image = process.argv[3] ?? "ubuntu:22.04";
// "build:<ref>": build a snapshot image at our sandbox size first (images.build), then boot from its imageId.
let imageId: string | undefined;
if (image.startsWith("build:")) {
  const t0 = performance.now();
  const img = await archil().images.build({ source: image.slice(6), vcpuCount: 2, memSizeMiB: 4096 });
  imageId = img.imageId;
  console.log(`image ${image.slice(6)} built: ${img.imageId} (${Math.round(performance.now() - t0)} ms)`);
}
const rec = store.getRepo(repo)?.serverless;
if (rec?.status !== "ready" || !rec.diskId) throw new Error(`${repo} has no ready serverless disk`);
assertOwnedDiskId(rec.diskId);
console.log(`repo disk ${rec.diskName} (${rec.diskId}), image ${image}`);

const env = Object.entries(rec.manifest?.env ?? {})
  .map(([k, v]) => `export ${k}="${v}"`)
  .join("; ");
const overlay = [
  "set -e",
  "mkdir -p /tmp/ar/u /tmp/ar/w " + WORKDIR,
  `mount -t overlay overlay -o lowerdir=${VM_REPO}/${REPO_SUBDIR},upperdir=/tmp/ar/u,workdir=/tmp/ar/w ${WORKDIR}`,
].join(" && ");

const ids: string[] = [];
const t = () => performance.now();
async function one(i: number) {
  const t0 = t();
  const sb = await createOwnedSandbox("session", repo, {
    name: sandboxName("probe", `mnt-${i}`),
    ...(imageId ? { imageId } : { baseImage: image }),
    vcpuCount: 2,
    memSizeMiB: 4096,
    maxTtlSeconds: 600,
    idleTtlSeconds: 300,
    onTimeout: "delete",
    network: egressPolicy(),
    mounts: [{ disk: rec!.diskId!, readOnly: true, path: VM_REPO }],
  });
  ids.push(sb.id);
  const bootMs = Math.round(t() - t0);
  const t1 = t();
  const first = await sb.exec("true", { cwd: "/" });
  const firstExecMs = Math.round(t() - t1);
  const o = await sb.exec(`${overlay} && echo overlay-ok`, { cwd: "/" });
  const w = await sb.exec(`touch ${VM_REPO}/x 2>&1 || true`, { cwd: "/" });
  const t2 = t();
  const run = await sb.exec(`export PATH=${VM_REPO}/.archilrun/bin:$PATH; cd ${WORKDIR} && ${env}; echo edit > NEW.txt && ls NEW.txt && python -V && (termgraph data/ex1.dat 2>&1 || ls -la .venv/bin | head -5) | head -12`, { cwd: "/" });
  const runMs = Math.round(t() - t2);
  const t3 = t();
  await sb.exec("true", { cwd: "/" });
  const warmExecMs = Math.round(t() - t3);
  console.log(`\n--- sandbox ${i} (${sb.name})`);
  console.log(`create→running ${bootMs} ms · first exec ${firstExecMs} ms (exit ${first.exitCode}) · later exec ${warmExecMs} ms`);
  console.log(`overlay: ${(o.stdout + o.stderr).trim()} (exit ${o.exitCode})`);
  console.log(`write to ro mount as root: ${(w.stdout + w.stderr).trim() || "(no error!)"}`);
  console.log(`command in overlay (${runMs} ms, exit ${run.exitCode}):\n${(run.stdout + run.stderr).trim()}`);
}

try {
  await Promise.all([one(1), one(2)]);
} catch (e) {
  console.error("probe failed:", e);
} finally {
  for (const id of ids) {
    const t0 = t();
    await destroyOwned(id).then(
      () => console.log(`deleted ${id} (${Math.round(t() - t0)} ms)`),
      (e) => console.error(`DELETE FAILED for our sandbox ${id}: ${e} (Archil deletes it at its 10-min TTL anyway)`),
    );
  }
}
