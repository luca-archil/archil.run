/**
 * Probe the disk-backed KV (src/core/kv.ts) under concurrency on a throwaway disk: locks, counters, sets, queues.
 * SAFETY: creates one disk (ar-probe-kv-…) via createOwnedDisk and deletes only it, via destroyOwnedDisk.
 * Usage: npx tsx --env-file=.env scripts/state-kv-probe.ts
 */
import type { Disk } from "disk";
import { createOwnedDisk, destroyOwnedDisk, diskName } from "../src/core/archil";
import { kvOnDisk } from "../src/core/kv";

let disk: Disk | undefined;
let bad = 0;
const check = (ok: boolean, msg: string) => {
  if (!ok) bad++;
  console.log(`${ok ? "✓" : "✗"} ${msg}`);
};
try {
  disk = await createOwnedDisk("probe", "probe/kv", diskName("probe-kv", "kv"));
  console.log(`created ${disk.name}`);
  const kv = kvOnDisk(disk);

  // Locks: 10 trials of 10 racing acquirers on a fresh key → exactly one winner each.
  let exact = 0;
  const lockMs: number[] = [];
  for (let t = 0; t < 10; t++) {
    const t0 = performance.now();
    const wins = (await Promise.all(Array.from({ length: 10 }, (_, i) => kv.set(`lock:${t}`, `w${i}`, { exSec: 60, nx: true })))).filter(Boolean).length;
    lockMs.push(performance.now() - t0);
    if (wins === 1) exact++;
    else console.log(`  trial ${t}: ${wins} winners`);
  }
  check(exact === 10, `lock: exactly one winner in ${exact}/10 trials of 10 racers (${Math.round(Math.max(...lockMs))} ms worst)`);
  check(!(await kv.set("lock:0", "late", { exSec: 60, nx: true })), "lock: a held lock can't be taken");
  const holder = await kv.get<string>("lock:0");
  check(typeof holder === "string" && holder.startsWith("w"), `lock: holder readable after racers appended (${holder})`);
  await kv.del("lock:0");
  check(await kv.set("lock:0", "again", { exSec: 60, nx: true }), "lock: free again after release");
  await kv.set("lock:exp", "x", { exSec: 1, nx: true });
  await new Promise((r) => setTimeout(r, 1500));
  check(await kv.set("lock:exp", "y", { exSec: 60, nx: true }), "lock: an expired lock can be taken");

  // Counters: 20 concurrent increments → 20.
  await Promise.all(Array.from({ length: 20 }, () => kv.incr("ctr:day", 3600)));
  check((await kv.count("ctr:day")) === 20, `counter: 20 concurrent increments → ${await kv.count("ctr:day")}`);

  // Sets with awkward member names.
  await Promise.all(["expressjs/cors", "psf/requests", "a b:c~d"].map((m) => kv.sadd("repos", m)));
  await kv.srem("repos", "psf/requests");
  const members = (await kv.smembers("repos")).sort();
  check(JSON.stringify(members) === JSON.stringify(["a b:c~d", "expressjs/cors"]), `set: members ${JSON.stringify(members)}`);

  // Queue: sequential pushes come out in order; pop removes them.
  for (const d of ["a", "b", "c", "d"]) await kv.rpush("in:s1", { d });
  const popped = await kv.lpopAll<{ d: string }>("in:s1", 200);
  check(popped.map((x) => x.d).join("") === "abcd", `queue: order ${popped.map((x) => x.d).join("")}`);
  check((await kv.lpopAll("in:s1", 200)).length === 0, "queue: empty after pop");

  // Values with expiry.
  await kv.set("v:1", { a: 1 }, { exSec: 1 });
  check((await kv.get<{ a: number }>("v:1"))?.a === 1, "value: readable");
  await new Promise((r) => setTimeout(r, 1200));
  check((await kv.get("v:1")) === null, "value: gone after expiry");
} catch (e) {
  bad++;
  console.error("probe failed:", (e as Error).message);
} finally {
  if (disk) {
    await destroyOwnedDisk(disk.id);
    console.log(`deleted ${disk.name}`);
  }
}
process.exit(bad ? 1 : 0);
