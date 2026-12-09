/**
 * One-time import of the old orchestrator's file store (.data/state.json) into the KV store the app now uses
 * (the state disk when ARCHIL_STATE_DISK_ID is set, else .data/kv.json). Carries over the ownership records for every disk
 * archil.run created, each repo's disk + manifest + tour, and session stats. Sandbox records are not carried over:
 * archil.run no longer creates sandboxes, and the import refuses to run if any recorded sandbox isn't marked deleted.
 * Usage: npm run import-state [-- path/to/state.json]
 */
import { readFileSync } from "node:fs";
import { kv, kvBackend } from "../src/core/kv";
import { store, type OwnedDisk, type RepoRecord, type SessionRecord } from "../src/core/store";

const path = process.argv[2] ?? ".data/state.json";
const s = JSON.parse(readFileSync(path, "utf8")) as {
  repos: Record<string, RepoRecord>;
  owned: Record<string, { name: string; deletedAt?: string }>;
  ownedDisks?: Record<string, OwnedDisk>;
  sessions: Record<string, SessionRecord>;
};

const liveSandboxes = Object.values(s.owned ?? {}).filter((o) => !o.deletedAt);
if (liveSandboxes.length) {
  console.error(`REFUSING: ${liveSandboxes.length} recorded sandbox(es) not marked deleted: ${liveSandboxes.map((o) => o.name).join(", ")}`);
  process.exit(1);
}

console.log(`importing ${path} into ${kvBackend()}`);
let disks = 0;
for (const d of Object.values(s.ownedDisks ?? {})) {
  await kv().set(`disk:${d.id}`, d);
  if (!d.deletedAt) await kv().sadd("disks:live", d.id);
  disks++;
}
let repos = 0;
for (const r of Object.values(s.repos ?? {})) {
  const { serverless, tour, ...meta } = r;
  await store.patchRepo(r.key, meta);
  if (serverless) await store.putRepoDisk(r.key, serverless);
  if (tour) await store.putTour(r.key, tour);
  repos++;
}
const sessions = Object.values(s.sessions ?? {}).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
for (const x of sessions) await store.addSession(x);
const live = await store.liveOwnedDisks();
console.log(`imported ${disks} disk records (${live.length} live: ${live.filter((d) => d.role === "repo-disk").length} repo disks, ${live.filter((d) => d.role === "scratch").length} scratch), ${repos} repos, ${sessions.length} sessions`);
