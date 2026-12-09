/**
 * Serverless-execution probe. Measures whether archil.run could run visitor commands with `disk.exec`
 * (a fresh microVM per command) instead of a sandbox per visitor.
 *
 * SAFETY: creates exactly two disks named ar-probe-*, writes their IDs to .data/probe-disks.json
 * BEFORE using them, and deletes only those IDs (after re-checking the name). Creates no sandboxes.
 * Never lists disks or sandboxes.
 *
 * Usage: npm run probe:exec            (run the probe, then clean up)
 *        npm run probe:exec -- --cleanup   (delete disks recorded by a crashed run)
 */
import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { Disk } from "disk";
import { archil } from "../src/core/archil.js";

const RECORD = ".data/probe-disks.json";
const PREFIX = "ar-probe-";
const NODE_IMAGE = "node:24-bookworm";

type Rec = { id: string; name: string; deletedAt?: string };
const load = (): Rec[] => (existsSync(RECORD) ? JSON.parse(readFileSync(RECORD, "utf8")) : []);
const save = (r: Rec[]) => {
  mkdirSync(".data", { recursive: true });
  writeFileSync(RECORD, JSON.stringify(r, null, 2));
};

async function createProbeDisk(role: string): Promise<Disk> {
  const name = `${PREFIX}${role}-${randomBytes(3).toString("hex")}`;
  const { disk } = await archil().disks.create({ name } as never);
  if (disk.name !== name) throw new Error(`created disk has unexpected name ${disk.name}`);
  save([...load(), { id: disk.id, name }]); // record before anything else touches it
  return disk;
}

/** Delete only disks this script recorded, after confirming the live name still matches. */
async function cleanup() {
  const recs = load();
  for (const r of recs) {
    if (r.deletedAt) continue;
    if (!r.name.startsWith(PREFIX)) throw new Error(`refusing: ${r.name} lacks ${PREFIX}`);
    try {
      const d = await archil().disks.get(r.id);
      if (d.name !== r.name) {
        console.error(`SKIP ${r.id}: live name ${d.name} != recorded ${r.name}`);
        continue;
      }
      await d.delete();
      console.log(`deleted ${r.name} (${r.id})`);
    } catch (e) {
      const msg = (e as Error).message;
      if (!/404|not found/i.test(msg)) {
        console.error(`delete ${r.name} failed: ${msg}`);
        continue;
      }
      console.log(`${r.name} already gone`);
    }
    r.deletedAt = new Date().toISOString();
    save(recs);
  }
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const fmt = (xs: number[]) => `p50 ${pct(xs, 50)} ms · p90 ${pct(xs, 90)} ms · min ${Math.min(...xs)} · max ${Math.max(...xs)}`;

type R = { exitCode?: number; stdout?: string; stderr?: string; timing?: { totalMs?: number; queueMs?: number; executeMs?: number } };
async function timed(label: string, fn: () => Promise<R>) {
  const t0 = performance.now();
  const r = await fn();
  const wall = Math.round(performance.now() - t0);
  const t = r.timing ?? {};
  console.log(`  ${label}: exit ${r.exitCode} · wall ${wall} ms · server total ${t.totalMs} / queue ${t.queueMs} / exec ${t.executeMs}`);
  return { r, wall };
}
const tail = (s = "", n = 400) => s.trim().slice(-n);

async function main() {
  if (process.argv.includes("--cleanup")) return cleanup();
  const results: Record<string, string> = {};
  const repo = await createProbeDisk("repo");
  const scratch = await createProbeDisk("scratch");
  console.log(`disks: ${repo.name} (${repo.id}), ${scratch.name} (${scratch.id})`);

  try {
    // 1. What's in the default exec image?
    console.log("\n1. default image contents");
    const { r: env } = await timed("probe", () =>
      repo.exec(`id; uname -r; for b in bash git node npm python3 uv; do printf '%s=' $b; command -v $b || echo -; done; grep -w overlay /proc/filesystems || echo no-overlay-fs; mount | grep -i archil | head -3`),
    );
    console.log(tail(env.stdout, 1500));

    // 2. Latency, default image (warm pool)
    console.log("\n2. latency: `true` x10, default image, sequential");
    const walls: number[] = [];
    const queues: number[] = [];
    for (let i = 0; i < 10; i++) {
      const { r, wall } = await timed(`#${i + 1}`, () => repo.exec("true"));
      walls.push(wall);
      if (r.timing?.queueMs != null) queues.push(r.timing.queueMs);
    }
    results["default image, wall"] = fmt(walls);
    results["default image, queue"] = fmt(queues);

    // 3. Latency, node image (on-demand boot)
    console.log(`\n3. latency: node -v x5, ${NODE_IMAGE}`);
    const nWalls: number[] = [];
    for (let i = 0; i < 5; i++) nWalls.push((await timed(`#${i + 1}`, () => repo.exec("node -v", { baseImage: NODE_IMAGE }))).wall);
    results[`${NODE_IMAGE}, wall`] = fmt(nWalls);

    // 4. Warm-up as one exec: clone + install onto the repo disk
    console.log("\n4. warm-up via exec (clone + npm install on the disk)");
    const { r: w, wall: wWall } = await timed("clone+install", () =>
      repo.exec(
        `set -e; git clone -q --depth 1 https://github.com/expressjs/cors repo && cd repo && npm install --ignore-scripts --no-audit --no-fund 2>&1 | tail -3; ls node_modules | wc -l; du -sh .`,
        { baseImage: NODE_IMAGE },
      ),
    );
    console.log(tail(w.stdout), tail(w.stderr));
    results["warm-up (clone+install) via exec"] = `${wWall} ms, exit ${w.exitCode}`;

    // 5. Run the test suite against a READ-ONLY repo mount (visitor command shape)
    console.log("\n5. npm test, repo disk mounted read-only");
    const { r: t, wall: tWall } = await timed("npm test (ro)", () =>
      archil().exec({ disks: { repo: { disk: repo.id, readOnly: true } }, command: "cd repo/repo && npm test 2>&1 | tail -6", baseImage: NODE_IMAGE }),
    );
    console.log(tail(t.stdout, 600));
    results["npm test on read-only mount"] = `${tWall} ms, exit ${t.exitCode}`;

    // 6. Overlay: read-only repo + per-visitor writable layer
    console.log("\n6. overlay: lower = read-only repo disk, upper = tmpfs, then upper = scratch disk");
    const ovTmp = `set -e; mkdir -p /tmp/ov/u /tmp/ov/w /tmp/ov/m; mount -t overlay overlay -o lowerdir=/mnt/archil/repo/repo,upperdir=/tmp/ov/u,workdir=/tmp/ov/w /tmp/ov/m && cd /tmp/ov/m && echo edit >> README.md && git diff --stat && echo OVERLAY_TMPFS_OK`;
    const { r: o1 } = await timed("overlay/tmpfs", () =>
      archil().exec({ disks: { repo: { disk: repo.id, readOnly: true } }, command: ovTmp, baseImage: NODE_IMAGE }),
    );
    console.log(tail(o1.stdout), tail(o1.stderr));
    results["overlay, upper on tmpfs"] = o1.stdout?.includes("OVERLAY_TMPFS_OK") ? "works" : `fails: ${tail(o1.stderr, 160)}`;

    const ovDisk = (body: string) =>
      `set -e; mkdir -p /mnt/archil/me/u /mnt/archil/me/w /tmp/m; mount -t overlay overlay -o lowerdir=/mnt/archil/repo/repo,upperdir=/mnt/archil/me/u,workdir=/mnt/archil/me/w /tmp/m && cd /tmp/m && ${body}`;
    const { r: o2 } = await timed("overlay/scratch write", () =>
      archil().exec({
        disks: { repo: { disk: repo.id, readOnly: true }, me: scratch.id },
        command: ovDisk(`echo "visitor edit" >> README.md && echo hello > NEW.txt && echo OVERLAY_DISK_OK`),
        baseImage: NODE_IMAGE,
      }),
    );
    console.log(tail(o2.stdout), tail(o2.stderr));
    const diskOverlayOk = !!o2.stdout?.includes("OVERLAY_DISK_OK");
    results["overlay, upper on scratch disk"] = diskOverlayOk ? "works" : `fails: ${tail(o2.stderr, 160)}`;

    if (diskOverlayOk) {
      const { r: o3 } = await timed("overlay/scratch read-back (new VM)", () =>
        archil().exec({
          disks: { repo: { disk: repo.id, readOnly: true }, me: scratch.id },
          command: ovDisk(`tail -1 README.md; cat NEW.txt`),
          baseImage: NODE_IMAGE,
        }),
      );
      const { r: o4 } = await timed("base repo untouched?", () => repo.exec(`tail -1 repo/README.md; test -e repo/NEW.txt && echo LEAKED || echo BASE_CLEAN`));
      console.log(tail(o3.stdout), "|", tail(o4.stdout));
      results["edits persist across VMs via scratch"] = o3.stdout?.includes("hello") ? "yes" : "no";
      results["base repo disk untouched"] = o4.stdout?.includes("BASE_CLEAN") && !o4.stdout?.includes("visitor edit") ? "yes" : "NO";
    }

    // 7. Streaming + terminal: an interactive shell inside one exec
    console.log("\n7. streamed exec with a terminal (interactive bash)");
    const t0 = performance.now();
    const proc = await repo.exec("bash -i", { stream: true, terminal: { cols: 100, rows: 30 } });
    const started = Math.round(performance.now() - t0);
    let first: number | undefined;
    let out = "";
    const dec = new TextDecoder();
    const reader = (async () => {
      for await (const c of proc.output) {
        first ??= Math.round(performance.now() - t0);
        out += dec.decode(c.data, { stream: true });
      }
    })();
    await new Promise((r) => setTimeout(r, 800));
    const tIn = performance.now();
    await proc.sendInput("echo ECHO_$((6*7)); tty\r");
    while (!out.includes("ECHO_42") && performance.now() - tIn < 10_000) await new Promise((r) => setTimeout(r, 20));
    const rtt = Math.round(performance.now() - tIn);
    await proc.sendInput("exit\r");
    await Promise.race([reader, new Promise((r) => setTimeout(r, 5000))]);
    const ok = out.includes("ECHO_42");
    console.log(`  started ${started} ms · first output ${first} ms · keystroke→output ${rtt} ms · tty: ${/\/dev\/pts\/\d+/.exec(out)?.[0] ?? "?"}`);
    results["interactive terminal in one exec"] = ok ? `works: start ${started} ms, first byte ${first} ms, input→output ${rtt} ms` : `no echo seen: ${JSON.stringify(out.slice(-200))}`;

    // 8. Parallelism
    console.log("\n8. 20 concurrent execs (default image)");
    const p0 = performance.now();
    const par = await Promise.allSettled(Array.from({ length: 20 }, () => repo.exec("sleep 1")));
    const parWall = Math.round(performance.now() - p0);
    const okN = par.filter((x) => x.status === "fulfilled" && (x.value as R).exitCode === 0).length;
    results["20 parallel `sleep 1`"] = `${okN}/20 ok in ${parWall} ms`;
    for (const x of par) if (x.status === "rejected") console.log("  rejected:", (x.reason as Error).message);
  } finally {
    console.log("\ncleanup");
    await cleanup();
  }

  console.log("\n=== results");
  for (const [k, v] of Object.entries(results)) console.log(`${k.padEnd(40)} ${v}`);
}

main().catch(async (e) => {
  console.error("probe failed:", e);
  process.exitCode = 1;
});
