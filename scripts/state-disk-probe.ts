/**
 * Probe: could archil.run keep its state on an Archil disk (object API) instead of Redis?
 * Measures put/get/head/list/append/delete latency from this machine, read-after-write consistency, and what happens
 * with concurrent writes (unique keys, and appends to one key).
 *
 * SAFETY: creates exactly one disk (ar-probe-state-…) through createOwnedDisk (recorded as ours before use) and deletes
 * only that disk, via destroyOwnedDisk, at the end. No listing of disks, nothing else touched.
 * Usage: npx tsx --env-file=.env scripts/state-disk-probe.ts
 */
import type { Disk } from "disk";
import { createOwnedDisk, destroyOwnedDisk, diskName } from "../src/core/archil";

const N = 15;
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor((xs.length * p) / 100))];
const fmt = (xs: number[]) => `p50 ${pct(xs, 50).toFixed(0)} ms · p90 ${pct(xs, 90).toFixed(0)} ms · min ${Math.min(...xs).toFixed(0)} · max ${Math.max(...xs).toFixed(0)}`;
async function time<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now();
  const r = await fn();
  return [r, performance.now() - t0];
}
async function bench(label: string, fn: (i: number) => Promise<unknown>) {
  const xs: number[] = [];
  for (let i = 0; i < N; i++) xs.push((await time(() => fn(i)))[1]);
  console.log(`${label.padEnd(28)} ${fmt(xs)}`);
}
const text = (b: Uint8Array) => new TextDecoder().decode(b);

let disk: Disk | undefined;
try {
  const [d, createMs] = await time(() => createOwnedDisk("probe", "probe/state", diskName("probe-state", "state")));
  disk = d;
  console.log(`created ${d.name} (${d.id}) in ${createMs.toFixed(0)} ms\n`);

  const [, first] = await time(() => d.putObject("warm.json", "{}", { contentType: "application/json" }));
  console.log(`first put (cold)             ${first.toFixed(0)} ms`);

  const rec = JSON.stringify({ id: "dsk-x", name: "ar-repo-x", role: "repo-disk", createdAt: new Date().toISOString(), pad: "x".repeat(300) });
  await bench("put small JSON", (i) => d.putObject(`repo/r${i}.json`, rec, { contentType: "application/json" }));
  await bench("get small JSON", (i) => d.getObject(`repo/r${i}.json`));
  await bench("head (exists)", (i) => d.headObject(`repo/r${i}.json`));
  await bench("head (missing)", (i) => d.headObject(`nope/${i}.json`));
  await bench("list prefix (15 keys)", () => d.listObjects("repo/", { recursive: true }));
  await bench("list empty prefix", (i) => d.listObjects(`empty${i}/`, { recursive: true }));
  await bench("append a line", (i) => d.appendObject("log/owned.jsonl", JSON.stringify({ i, at: Date.now() }) + "\n"));
  await bench("delete", (i) => d.deleteObject(`repo/r${i}.json`));

  // The keystroke-queue pattern: one poll = list a prefix (usually empty), and on a hit get + delete.
  await bench("queue poll (empty)", (i) => d.listObjects(`input/s${i}/`, { recursive: true }));
  await bench("queue hit (put→list→get→del)", async (i) => {
    await d.putObject(`input/q/${Date.now()}-${i}`, "a");
    const l = await d.listObjects("input/q/", { recursive: true });
    for (const o of l.objects) {
      await d.getObject(o.key);
      await d.deleteObject(o.key);
    }
  });

  console.log("\nconsistency");
  {
    const key = `raw/${Date.now()}.json`;
    await d.putObject(key, "v1");
    const g1 = text(await d.getObject(key));
    await d.putObject(key, "v2");
    const g2 = text(await d.getObject(key));
    const listed = (await d.listObjects("raw/", { recursive: true })).objects.some((o) => o.key === key);
    console.log(`  read-after-write: ${g1 === "v1" && g2 === "v2" ? "ok" : `STALE (${g1}, ${g2})`}; listed right after put: ${listed}`);
    await d.deleteObject(key);
    const gone = !(await d.objectExists(key));
    const stillListed = (await d.listObjects("raw/", { recursive: true })).objects.some((o) => o.key === key);
    console.log(`  read-after-delete: ${gone ? "ok" : "STILL THERE"}; listed right after delete: ${stillListed}`);
  }

  console.log("\nconcurrency");
  {
    const [, ms] = await time(() => Promise.all(Array.from({ length: 20 }, (_, i) => d.putObject(`conc/k${i}`, String(i)))));
    const n = (await d.listObjects("conc/", { recursive: true })).objects.length;
    console.log(`  20 parallel puts to unique keys: ${n}/20 listed (${ms.toFixed(0)} ms total)`);
  }
  {
    const [res, ms] = await time(() => Promise.allSettled(Array.from({ length: 20 }, (_, i) => d.appendObject("conc/append.log", `line-${i}\n`))));
    const failed = res.filter((r) => r.status === "rejected");
    const lines = text(await d.getObject("conc/append.log")).split("\n").filter(Boolean);
    console.log(`  20 parallel appends to one key: ${lines.length}/20 lines present, ${new Set(lines).size} distinct, ${failed.length} rejected (${ms.toFixed(0)} ms total)`);
    if (failed.length) console.log(`    first rejection: ${(failed[0] as PromiseRejectedResult).reason?.message?.slice(0, 200)}`);
  }
  {
    // Lost-update check: 10 parallel read-modify-write increments of one counter.
    await d.putObject("conc/counter", "0");
    await Promise.all(Array.from({ length: 10 }, async () => d.putObject("conc/counter", String(Number(text(await d.getObject("conc/counter"))) + 1))));
    console.log(`  10 parallel read-modify-write increments: counter = ${text(await d.getObject("conc/counter"))} (10 if no updates were lost)`);
  }
} catch (e) {
  console.error("probe failed:", (e as Error).message);
} finally {
  if (disk) {
    const [, ms] = await time(() => destroyOwnedDisk(disk!.id));
    console.log(`\ndeleted ${disk.name} in ${ms.toFixed(0)} ms`);
  }
}
